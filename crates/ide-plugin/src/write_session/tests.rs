use super::*;
use std::io::Write;

fn version(path: &Path) -> String {
    source_version(path).unwrap().revision
}

fn pending(target: &Path) -> Session {
    fs::write(target, b"original").unwrap();
    let mut session = Session::begin(target, &version(target), target).unwrap();
    session.append(b"complete replacement").unwrap();
    session
}

#[test]
fn failed_replace_keeps_complete_new_bytes_and_recovers_the_original() {
    for code in [1176, 1177] {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("日志.xml");
        let session = pending(&target);
        let new = session.output.path().to_owned();
        let err = session
            .commit_with(
                || Ok(()),
                |_, _| Ok(false),
                |original, staged, backup| {
                    assert_eq!(fs::read(staged).unwrap(), b"complete replacement");
                    if code == 1177 {
                        fs::rename(original, backup)?;
                    }
                    Err(io::Error::from_raw_os_error(code))
                },
            )
            .unwrap_err();
        assert!(matches!(err, HostError::Failed(m) if m.contains(new.to_str().unwrap())));
        assert_eq!(fs::read(&target).unwrap(), b"original");
        assert_eq!(fs::read(new).unwrap(), b"complete replacement");
    }
}

#[test]
fn recovery_never_clobbers_a_new_arrival_or_removes_either_copy() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("log");
    let session = pending(&target);
    let new = session.output.path().to_owned();
    let mut saved = PathBuf::new();
    let err = session
        .commit_with(
            || Ok(()),
            |_, _| Ok(false),
            |original, _staged, backup| {
                saved = backup.to_owned();
                fs::rename(original, backup)?;
                fs::write(original, b"another program")?;
                Err(io::Error::from_raw_os_error(1177))
            },
        )
        .unwrap_err();
    assert!(
        matches!(err, HostError::Failed(m) if m.contains(new.to_str().unwrap()) && m.contains(saved.to_str().unwrap()))
    );
    assert_eq!(fs::read(target).unwrap(), b"another program");
    assert_eq!(fs::read(saved).unwrap(), b"original");
    assert_eq!(fs::read(new).unwrap(), b"complete replacement");
}

#[test]
fn missing_original_and_backup_can_still_publish_the_verified_new_file() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("log");
    let session = pending(&target);
    let staged = session.output.path().to_owned();
    let notice = session
        .commit_with(
            || Ok(()),
            |_, _| Ok(false),
            |original, _, _| {
                fs::remove_file(original)?;
                Err(io::Error::from_raw_os_error(1176))
            },
        )
        .unwrap()
        .unwrap();
    assert!(notice.contains(staged.to_str().unwrap()));
    assert_eq!(fs::read(&target).unwrap(), b"complete replacement");
    fs::write(target, b"").unwrap();
    assert_eq!(fs::read(staged).unwrap(), b"complete replacement");
}

#[test]
fn a_concurrent_change_to_the_old_file_is_not_silently_discarded() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("log");
    let session = pending(&target);
    let mut saved = PathBuf::new();
    let notice = session
        .commit_with(
            || Ok(()),
            |_, _| Ok(false),
            |original, staged, backup| {
                saved = backup.to_owned();
                fs::rename(original, backup)?;
                fs::write(backup, b"concurrent edit")?;
                fs::rename(staged, original)
            },
        )
        .unwrap()
        .unwrap();
    assert!(notice.contains(saved.to_str().unwrap()));
    assert_eq!(fs::read(saved).unwrap(), b"concurrent edit");
    assert_eq!(fs::read(target).unwrap(), b"complete replacement");
}

#[test]
fn an_occupied_backup_name_aborts_before_replacement() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("log");
    let session = pending(&target);
    let backup = session.output.path().with_extension("bak");
    fs::write(&backup, b"unrelated").unwrap();
    assert!(session.commit(|| Ok(()), |_, _| Ok(false)).is_err());
    assert_eq!(fs::read(backup).unwrap(), b"unrelated");
    assert_eq!(fs::read(target).unwrap(), b"original");
}

#[cfg(windows)]
#[test]
fn a_windows_sharing_violation_preserves_both_files() {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};

    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("busy.log");
    let session = pending(&target);
    let new = session.output.path().to_owned();
    let _reader = File::options().read(true).share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE).open(&target).unwrap();
    let err = session.commit(|| Ok(()), |_, _| Ok(false)).unwrap_err();
    assert!(matches!(err, HostError::Failed(m) if m.contains(new.to_str().unwrap())));
    assert_eq!(fs::read(target).unwrap(), b"original");
    assert_eq!(fs::read(new).unwrap(), b"complete replacement");
}

#[test]
fn a_success_code_is_not_enough_to_discard_the_backup() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("log");
    let session = pending(&target);
    let mut saved = PathBuf::new();
    let err = session
        .commit_with(
            || Ok(()),
            |_, _| Ok(false),
            |original, staged, backup| {
                saved = backup.to_owned();
                fs::rename(original, backup)?;
                fs::rename(staged, original)?;
                fs::write(original, b"short")
            },
        )
        .unwrap_err();
    assert!(matches!(err, HostError::Failed(m) if m.contains(saved.to_str().unwrap())));
    assert_eq!(fs::read(saved).unwrap(), b"original");
}

#[test]
fn cancel_or_corruption_during_verification_cannot_change_the_original() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("log");
    let cancelled = pending(&target);
    assert_eq!(cancelled.commit(|| Err(HostError::Cancelled), |_, _| Ok(false)), Err(HostError::Cancelled));
    let damaged = pending(&target);
    fs::write(damaged.output.path(), b"COMPLETE REPLACEMENT").unwrap();
    assert!(damaged.commit(|| Ok(()), |_, _| Ok(false)).is_err());
    assert_eq!(fs::read(target).unwrap(), b"original");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn swapped_staging_entry_is_neither_published_nor_deleted() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("log");
    let session = pending(&target);
    let new = session.output.path().to_owned();
    fs::rename(&new, dir.path().join("moved")).unwrap();
    fs::write(&new, b"other").unwrap();
    assert_eq!(session.commit(|| Ok(()), |_, _| Ok(false)), Err(HostError::Stale));
    assert_eq!(fs::read(target).unwrap(), b"original");
    assert_eq!(fs::read(new).unwrap(), b"other");
}

#[test]
fn verified_overwrite_removes_the_unchanged_backup_silently() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("日志.xml");
    let mut session = pending(&target);
    session.copy_range(1, 3, || Ok(())).unwrap();
    assert_eq!(session.commit(|| Ok(()), |_, _| Ok(false)), Ok(None));
    assert_eq!(fs::read(&target).unwrap(), b"complete replacementrig");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn cleanup_preserves_the_original_on_truncation_or_removal_failure() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("log");
    let backup = dir.path().join("old.bak");
    fs::write(&backup, b"original").unwrap();
    let old = source_version(&backup).unwrap();
    fs::write(&target, b"replacement").unwrap();
    let confirmed = source_version(&target).unwrap();
    let warning = publish::finish_overwrite(&target, &confirmed, &backup, &old, |_| {
        Err(io::Error::new(io::ErrorKind::PermissionDenied, "busy"))
    })
    .unwrap()
    .unwrap();
    assert!(warning.contains(backup.to_str().unwrap()) && warning.contains("busy"));
    assert_eq!(fs::read(&target).unwrap(), b"replacement");
    fs::write(&target, b"").unwrap();
    let err = publish::finish_overwrite(&target, &confirmed, &backup, &old, |p| fs::remove_file(p)).unwrap_err();
    assert!(matches!(err, HostError::Failed(m) if m.contains(backup.to_str().unwrap())));
    assert_eq!(fs::read(&backup).unwrap(), b"original");
}

#[test]
fn a_same_size_edit_after_readback_cannot_pass_the_final_digest_check() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("log");
    let session = pending(&target);
    let backup = session.output.path().with_extension("bak");
    let err = session
        .commit_with(
            || Ok(()),
            |_, _| Ok(false),
            |original, staged, backup| {
                let time = fs::metadata(staged)?.modified()?;
                fs::write(staged, b"COMPLETE REPLACEMENT")?;
                File::options().write(true).open(staged)?.set_modified(time)?;
                publish::replace(original, staged, backup)
            },
        )
        .unwrap_err();
    assert!(matches!(err, HostError::Failed(m) if m.contains(backup.to_str().unwrap())));
    assert_eq!(fs::read(backup).unwrap(), b"original");
}

#[test]
fn cleanup_follows_our_file_and_never_an_unrelated_replacement() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("log");
    for exit in 0..3 {
        let session = pending(&target);
        let staged = session.output.path().to_owned();
        let moved = staged.with_extension("moved");
        fs::rename(&staged, &moved).unwrap();
        fs::write(&staged, b"unrelated").unwrap();
        match exit {
            0 => drop(session),
            1 => assert_eq!(session.commit(|| Err(HostError::Cancelled), |_, _| Ok(false)), Err(HostError::Cancelled)),
            _ => assert_eq!(session.commit(|| Ok(()), |_, _| Err(HostError::Stale)), Err(HostError::Stale)),
        }
        assert_eq!(fs::read(staged).unwrap(), b"unrelated");
        assert!(!moved.exists());
    }
}

#[cfg(unix)]
#[test]
fn renamed_parent_does_not_redirect_cleanup() {
    let dir = tempfile::tempdir().unwrap();
    let parent = dir.path().join("project");
    let moved = dir.path().join("moved");
    fs::create_dir(&parent).unwrap();
    let session = pending(&parent.join("file"));
    let name = session.output.path().to_owned();
    fs::rename(&parent, &moved).unwrap();
    fs::create_dir(&parent).unwrap();
    fs::write(&name, b"another file").unwrap();
    drop(session);
    assert_eq!(fs::read(&name).unwrap(), b"another file");
    assert_eq!(fs::read_dir(moved).unwrap().count(), 1);
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn exchange_keeps_a_third_version_installed_by_a_racing_writer() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("log");
    let session = pending(&target);
    let backup = session.output.path().with_extension("bak");
    let third = dir.path().join("third");
    fs::write(&third, b"third version").unwrap();
    let notice = session
        .commit_with(
            || Ok(()),
            |_, _| Ok(false),
            |original, staged, backup| {
                fs::rename(&third, original)?;
                publish::replace(original, staged, backup)
            },
        )
        .unwrap()
        .unwrap();
    assert!(notice.contains(backup.to_str().unwrap()));
    assert_eq!(fs::read(backup).unwrap(), b"third version");
    assert_eq!(fs::read(target).unwrap(), b"complete replacement");
}

#[test]
fn failed_restore_reports_why_along_with_both_recovery_paths() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("log");
    let session = pending(&target);
    let staged = session.output.path().to_owned();
    let backup = staged.with_extension("bak");
    let err = session
        .commit_with_recovery(
            || Ok(()),
            |_, _| Ok(false),
            |original, _, backup| {
                fs::rename(original, backup)?;
                Err(io::Error::from_raw_os_error(1177))
            },
            |_, _| Err(io::Error::other("links unavailable")),
        )
        .unwrap_err();
    assert!(matches!(err, HostError::Failed(m) if m.contains("not restored") && m.contains("links unavailable")
        && m.contains(staged.to_str().unwrap()) && m.contains(backup.to_str().unwrap())));
    assert!(!target.exists());
    assert_eq!(fs::read(backup).unwrap(), b"original");
    assert_eq!(fs::read(staged).unwrap(), b"complete replacement");
}

#[test]
fn save_choice_checks_the_selected_path_and_disk_state_before_begin() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("source");
    let target = dir.path().join("out");
    fs::write(&source, b"input").unwrap();
    let name = target.to_str().unwrap();
    let selected = SaveChoice::capture(name.into(), target.clone());
    fs::write(&target, b"created meanwhile").unwrap();
    let session = Session::begin(&source, &version(&source), &target).unwrap();
    assert!(selected.applies(name, &target));
    assert_eq!(selected.validate(&session), Err(HostError::Stale));
}

#[cfg(target_os = "linux")]
#[test]
fn unix_named_user_acl_survives_replacement() {
    use rustix::fs::{XattrFlags, getxattr, setxattr};
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("log");
    let session = pending(&target);
    // Linux ACL v2: owner rw, uid 65534 r, group none, mask r, others none.
    let mut acl = 2u32.to_le_bytes().to_vec();
    for (tag, permissions, uid) in
        [(1u16, 6u16, u32::MAX), (2, 4, 65534), (4, 0, u32::MAX), (16, 4, u32::MAX), (32, 0, u32::MAX)]
    {
        acl.extend_from_slice(&tag.to_le_bytes());
        acl.extend_from_slice(&permissions.to_le_bytes());
        acl.extend_from_slice(&uid.to_le_bytes());
    }
    let name = "system.posix_acl_access";
    match setxattr(&target, name, &acl, XattrFlags::empty()) {
        Err(rustix::io::Errno::OPNOTSUPP) => return,
        other => other.unwrap(),
    }
    session.commit(|| Ok(()), |_, _| Ok(false)).unwrap();
    let mut after = vec![0; acl.len()];
    getxattr(&target, name, &mut after[..]).unwrap();
    assert_eq!(after, acl);
}

#[test]
fn rotating_a_log_after_preview_rejects_even_an_equal_size_and_timestamp() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("server.log");
    fs::write(&source, b"old").unwrap();
    let modified = fs::metadata(&source).unwrap().modified().unwrap();
    let preview = version(&source);
    fs::rename(&source, dir.path().join("previous")).unwrap();
    fs::write(&source, b"new").unwrap();
    File::options().write(true).open(&source).unwrap().set_modified(modified).unwrap();
    assert!(matches!(Session::begin(&source, &preview, &source), Err(HostError::Stale)));
    assert_eq!(fs::read(&source).unwrap(), b"new");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
}

#[test]
fn external_changes_win_over_pending_output() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("log");
    let target = dir.path().join("export");
    fs::write(&source, b"start").unwrap();
    let mut session = Session::begin(&source, &version(&source), &source).unwrap();
    session.append(b"replacement").unwrap();
    File::options().append(true).open(&source).unwrap().write_all(b" appended").unwrap();
    assert_eq!(session.commit(|| Ok(()), |_, _| Ok(false)), Err(HostError::Stale));
    assert_eq!(fs::read(&source).unwrap(), b"start appended");
    for content in [b"first".as_slice(), b"larger"] {
        let session = Session::begin(&source, &version(&source), &target).unwrap();
        fs::write(&target, content).unwrap();
        assert_eq!(session.commit(|| Ok(()), |_, _| Ok(false)), Err(HostError::Stale));
        assert_eq!(fs::read(&target).unwrap(), content);
    }
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
}

#[test]
fn copy_is_bounded_cancellable_and_rejects_overflow_and_short_reads() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("large");
    let size = (1u64 << 33) + 4;
    let mut file = File::create(&path).unwrap();
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::{IO::DeviceIoControl, Ioctl::FSCTL_SET_SPARSE};
        let mut returned = 0;
        // SAFETY: the handle is open for writing and SET_SPARSE takes no input or output buffer.
        let ok = unsafe {
            DeviceIoControl(
                file.as_raw_handle(),
                FSCTL_SET_SPARSE,
                std::ptr::null(),
                0,
                std::ptr::null_mut(),
                0,
                &mut returned,
                std::ptr::null_mut(),
            )
        };
        assert_ne!(ok, 0, "cannot mark test file sparse: {}", io::Error::last_os_error());
    }
    file.seek(SeekFrom::Start(size - 4)).unwrap();
    file.write_all(b"tail").unwrap();
    let start = || Session::begin(&path, &version(&path), &path).unwrap();
    for (offset, len) in [(size, 1), (size + 1, 0), (u64::MAX, 2), (1, u64::MAX)] {
        assert!(matches!(start().copy_range(offset, len, || Ok(())), Err(HostError::Invalid(_))));
    }
    let mut session = start();
    let mut checks = 0;
    let result = session.copy_range(0, size, || {
        checks += 1;
        if checks > 1 { Err(HostError::Cancelled) } else { Ok(()) }
    });
    assert_eq!(result, Err(HostError::Cancelled));
    drop(session);
    let mut session = start();
    session.copy_range(size - 4, 4, || Ok(())).unwrap();
    file.set_len(0).unwrap();
    assert_eq!(session.copy_range(0, 1, || Ok(())), Err(HostError::Stale));
    drop(session);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn large_copy_preserves_bytes_and_checks_target_again_at_commit() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("source");
    let target = dir.path().join("target");
    let size = crate::sandbox::MAX_READ_BYTES + 42;
    File::create(&source).unwrap().set_len(size).unwrap();
    fs::write(&target, b"old").unwrap();
    let start = || Session::begin(&source, &version(&source), &target).unwrap();
    let failure = HostError::Invalid("unsaved changes".into());
    assert_eq!(start().commit(|| Ok(()), |_, _| Err(failure.clone())), Err(failure));
    assert_eq!(fs::read(&target).unwrap(), b"old");
    let mut session = start();
    session.copy_range(0, size, || Ok(())).unwrap();
    session.append(b"end").unwrap();
    session.commit(|| Ok(()), |_, _| Ok(false)).unwrap();
    let mut output = File::open(&target).unwrap();
    assert_eq!(output.metadata().unwrap().len(), size + 3);
    output.seek(SeekFrom::Start(size - 1)).unwrap();
    let mut bytes = [0; 4];
    output.read_exact(&mut bytes).unwrap();
    assert_eq!(&bytes, b"\0end");
}

#[cfg(unix)]
#[test]
fn replace_keeps_mode_but_private_files_remain_owner_only() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("script");
    fs::write(&path, b"hello").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o750)).unwrap();
    for (private, mode) in [(false, 0o750), (true, 0o600)] {
        let mut session = Session::begin(&path, &version(&path), &path).unwrap();
        session.append(b"hello").unwrap();
        session.commit(|| Ok(()), |_, _| Ok(private)).unwrap();
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, mode);
    }
}
