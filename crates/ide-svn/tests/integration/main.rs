#[path = "../common/mod.rs"]
mod common;

mod feedback;
mod ij_auth;
mod ij_changelists;
mod ij_committed;
mod ij_externals;
mod ij_files;
mod ij_history;
mod ij_merge;
mod ij_rename_rollback;
mod incoming_and_branches;
#[cfg(unix)]
mod linked_folders;
mod matrix;
mod merge_ui;
mod remote_browser;
mod settings;
mod shelf;
mod uncommitted_add;
mod unversioned_dirs;
mod wc_ops;
mod working_copy;
