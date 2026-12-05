//! Subversion in a project: its [`SvnContext`] (Settings › Version Control ›
//! Subversion as the project has them) and svn's prompts shown in the
//! project's window through the askpass dialog (`IdeEvent::Askpass`, answered
//! with `ssh_askpass_answer`).

use ide_core::event::{AskpassKind, SharedSink};
use ide_core::{CancellationToken, IdeEvent};
use ide_svn::{Prompt, PromptHandler, Settings, SvnContext};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, mpsc};
use std::time::Duration;

/// Prompt ids of svn, apart from those the askpass server hands out (counting from 1).
static NEXT_ID: AtomicU64 = AtomicU64::new(1 << 48);
static PENDING: Mutex<Option<HashMap<u64, mpsc::Sender<Option<String>>>>> = Mutex::new(None);
/// How long a prompt waits for the user before the command is cancelled.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// Delivers the answer to svn prompt `id`; false when no svn command waits for it.
pub fn answer_prompt(id: u64, answer: Option<String>) -> bool {
    match PENDING.lock().as_mut().and_then(|p| p.remove(&id)) {
        Some(tx) => tx.send(answer).is_ok(),
        None => false,
    }
}

/// The context of a new project: prompts open in its window when `prompts`.
pub(crate) fn context(sink: &SharedSink, prompts: bool) -> Arc<SvnContext> {
    let ctx = Arc::new(SvnContext::new(Settings::default()));
    if prompts {
        ctx.set_prompt_handler(Some(Arc::new(WindowPrompts { sink: sink.clone() })));
    }
    ctx
}

/// The svn run settings from a project's `vcs.svn`; `svn+ssh://` passphrases go to
/// the app's askpass like git's.
pub(crate) fn settings(svn: &ide_core::workflow_settings::SvnSettings) -> Settings {
    let path = |s: &str| (!s.trim().is_empty()).then(|| PathBuf::from(s.trim()));
    let branch_configurations = svn
        .branch_configurations
        .iter()
        .map(|(k, v)| {
            (
                k.clone(),
                ide_svn::BranchConfig { trunk_url: v.trunk_url.clone(), branch_locations: v.branch_locations.clone() },
            )
        })
        .collect();
    Settings {
        executable: path(&svn.executable),
        interactive: svn.interactive,
        config_dir: if svn.use_custom_config_dir { path(&svn.config_dir) } else { None },
        env: ide_vcs::askpass_env(),
        branch_configurations,
    }
}

struct WindowPrompts {
    sink: SharedSink,
}

impl PromptHandler for WindowPrompts {
    fn answer(&self, prompt: &Prompt) -> Option<String> {
        self.answer_until(prompt, &CancellationToken::new())
    }

    /// The dialog closes when the command is cancelled (the Cancel of its progress), not only
    /// when the user answers or after [`ANSWER_TIMEOUT`].
    fn answer_until(&self, prompt: &Prompt, cancel: &CancellationToken) -> Option<String> {
        let (text, kind) = describe(prompt);
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        PENDING.lock().get_or_insert_default().insert(id, tx);
        self.sink.emit(IdeEvent::Askpass { id, prompt: text, kind, remember: false });
        let asked = std::time::Instant::now();
        let answer = loop {
            match rx.recv_timeout(Duration::from_millis(50)) {
                Ok(answer) => break answer,
                Err(mpsc::RecvTimeoutError::Disconnected) => break None,
                Err(mpsc::RecvTimeoutError::Timeout) if cancel.is_cancelled() || asked.elapsed() >= ANSWER_TIMEOUT => {
                    break None;
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        };
        if let Some(pending) = PENDING.lock().as_mut() {
            pending.remove(&id);
        }
        self.sink.emit(IdeEvent::AskpassDone { id });
        reply(prompt, answer?)
    }
}

/// The dialog's text and input for a prompt.
pub(crate) fn describe(prompt: &Prompt) -> (String, AskpassKind) {
    let realm = |realm: &str| if realm.is_empty() { String::new() } else { format!(" ({realm})") };
    match prompt {
        Prompt::Username { realm: r } => (format!("Subversion username{}:", realm(r)), AskpassKind::Text),
        Prompt::Password { realm: r, username } => {
            (format!("Subversion password for '{username}'{}:", realm(r)), AskpassKind::Secret)
        }
        Prompt::ClientCertificate { realm: r } => (format!("Client certificate file{}:", realm(r)), AskpassKind::Text),
        Prompt::ClientCertificatePassphrase { file, .. } => {
            (format!("Passphrase for client certificate '{file}':"), AskpassKind::Secret)
        }
        Prompt::ServerCertificate { details, permanent, .. } => {
            let keep = if *permanent { "Trust it and remember the choice?" } else { "Trust it for this command?" };
            (format!("{details}\n\n{keep}"), AskpassKind::Confirm)
        }
        Prompt::StorePlaintext { details } => {
            (format!("{details}\n\nStore the password unencrypted?"), AskpassKind::Confirm)
        }
    }
}

/// What svn reads for the dialog's answer: a confirmation is `yes` / `no`.
pub(crate) fn reply(prompt: &Prompt, answer: String) -> Option<String> {
    let yes = answer == "yes";
    Some(match prompt {
        Prompt::ServerCertificate { permanent: true, .. } if yes => "p".into(),
        Prompt::ServerCertificate { .. } if yes => "t".into(),
        Prompt::ServerCertificate { .. } => "R".into(),
        Prompt::StorePlaintext { .. } => if yes { "yes" } else { "no" }.into(),
        _ => answer,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_prompts_to_the_askpass_dialog() {
        let cert =
            Prompt::ServerCertificate { url: "https://h".into(), details: "Fingerprint: AB".into(), permanent: true };
        assert_eq!(describe(&cert).1, AskpassKind::Confirm);
        assert_eq!(reply(&cert, "yes".into()).as_deref(), Some("p"));
        assert_eq!(reply(&cert, "no".into()).as_deref(), Some("R"));
        let temporary = Prompt::ServerCertificate { url: String::new(), details: String::new(), permanent: false };
        assert_eq!(reply(&temporary, "yes".into()).as_deref(), Some("t"));
        let password = Prompt::Password { realm: "<svn://h:3690> Test".into(), username: "ann".into() };
        assert_eq!(
            describe(&password),
            ("Subversion password for 'ann' (<svn://h:3690> Test):".into(), AskpassKind::Secret)
        );
        assert_eq!(reply(&password, "secret".into()).as_deref(), Some("secret"));
    }

    #[test]
    fn answers_reach_only_waiting_prompts() {
        assert!(!answer_prompt(7, None));
        let events: Arc<Mutex<Vec<u64>>> = Arc::default();
        let seen = events.clone();
        let sink: SharedSink = Arc::new(move |e: IdeEvent| {
            if let IdeEvent::Askpass { id, .. } = e {
                seen.lock().push(id);
            }
        });
        let handler = WindowPrompts { sink };
        let asked = std::thread::spawn(move || handler.answer(&Prompt::Username { realm: String::new() }));
        let id = loop {
            if let Some(id) = events.lock().first().copied() {
                break id;
            }
            std::thread::sleep(Duration::from_millis(5));
        };
        assert!(answer_prompt(id, Some("ann".into())));
        assert_eq!(asked.join().unwrap().as_deref(), Some("ann"));
    }

    /// Review #2 P1-15: a cancelled command closes its prompt at once, not after ten minutes.
    #[test]
    fn a_cancelled_command_closes_its_prompt() {
        let done: Arc<Mutex<Vec<u64>>> = Arc::default();
        let seen = done.clone();
        let sink: SharedSink = Arc::new(move |e: IdeEvent| {
            if let IdeEvent::AskpassDone { id } = e {
                seen.lock().push(id);
            }
        });
        let handler = WindowPrompts { sink };
        let cancel = CancellationToken::new();
        let later = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            later.cancel();
        });
        let started = std::time::Instant::now();
        assert_eq!(handler.answer_until(&Prompt::Username { realm: String::new() }, &cancel), None);
        assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());
        assert_eq!(done.lock().len(), 1, "the dialog is told to close");
    }
}
