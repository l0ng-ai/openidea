use openidea_plugin::{Error, host::fs, mock::MockHost};

#[test]
fn a_session_publishes_only_the_requested_bytes_in_call_order() {
    let _mock = MockHost::install().with_capabilities(&[]);
    let path = format!("{}/log", fs::plugin_dir().unwrap());
    fs::write_bytes(&path, b"\xffERROR\r\nold").unwrap();
    let version = fs::source_version_of(&path).unwrap();
    assert_eq!(version.size, 11);
    assert_eq!(fs::read_range(&path, 0, 3).unwrap().data, b"\xffER");
    assert_eq!(fs::read_range(&path, 3, 3).unwrap().data, b"ROR");

    let write = fs::begin_write(&path, &version.revision, &path).unwrap();
    write.copy_range(0, 1).unwrap();
    write.append(b"WARNING").unwrap();
    write.copy_range(6, 2).unwrap();
    assert_eq!(fs::read_bytes(&path).unwrap(), b"\xffERROR\r\nold");
    fs::commit(write).unwrap();
    assert_eq!(fs::read_bytes(&path).unwrap(), b"\xffWARNING\r\n");
    assert_ne!(fs::source_version_of(&path).unwrap().revision, version.revision);
}

#[test]
fn save_as_needs_source_read_and_target_write_but_not_the_reverse() {
    let mock = MockHost::install().with_capabilities(&["fs.read:/in"]);
    mock.add_external_file("/in/log", "abcd");
    let v = fs::source_version_of("/in/log").unwrap();
    let begin = || fs::begin_write("/in/log", &v.revision, "/out/log");
    assert!(matches!(begin(), Err(Error::Denied(c)) if c == "fs.write:/out/log"));
    let mock = mock.with_capabilities(&["fs.write:/out"]);
    assert!(matches!(begin(), Err(Error::Denied(c)) if c == "fs.read:/in/log"));
    let mock = mock.with_capabilities(&["fs.read:/in", "fs.write:/out"]);
    let write = begin().unwrap();
    write.copy_range(2, 2).unwrap();
    write.copy_range(0, 2).unwrap();
    fs::commit(write).unwrap();
    let _mock = mock.with_capabilities(&["fs.read:/in", "fs.read:/out"]);
    assert_eq!(fs::read_file("/out/log").unwrap(), "cdab");
    assert_eq!(fs::source_version_of("/in/log").unwrap(), v);
}

#[test]
fn same_size_replacements_before_begin_or_commit_are_stale() {
    let mock = MockHost::install().with_capabilities(&["fs.read:/logs", "fs.write:/logs"]);
    let (source, target) = ("/logs/source", "/logs/target");
    mock.add_external_file(source, "old");
    let v = fs::source_version_of(source).unwrap();
    let write = fs::begin_write(source, &v.revision, target).unwrap();
    write.copy_range(0, 3).unwrap();
    fs::write_bytes(source, b"new").unwrap();
    assert!(matches!(fs::begin_write(source, &v.revision, target), Err(Error::Stale)));
    assert_eq!(fs::commit(write), Err(Error::Stale));
    assert!(matches!(fs::stat(target), Err(Error::NotFound(_))));

    let v = fs::source_version_of(source).unwrap();
    for replacement in ["one", "two"] {
        let write = fs::begin_write(source, &v.revision, target).unwrap();
        mock.add_external_file(target, replacement);
        assert_eq!(fs::commit(write), Err(Error::Stale));
        assert_eq!(fs::read_file(target).unwrap(), replacement);
    }
    mock.add_external_file(source, "new");
    assert!(matches!(fs::begin_write(source, &v.revision, target), Err(Error::Stale)));
}

#[test]
fn dropping_or_failing_a_write_discards_the_entire_session() {
    let _mock = MockHost::install();
    let path = format!("{}/source", fs::plugin_dir().unwrap());
    fs::write_file(&path, "abcd").unwrap();
    let v = fs::source_version_of(&path).unwrap();
    let begin = || fs::begin_write(&path, &v.revision, &path).unwrap();
    let write = begin();
    write.append(b"partial").unwrap();
    drop(write);
    for (offset, length) in [(3, 2), (u64::MAX, 1), (1, u64::MAX)] {
        let write = begin();
        write.copy_range(0, 1).unwrap();
        assert!(matches!(write.copy_range(offset, length), Err(Error::Invalid(_))));
        assert!(write.append(b"more").is_err());
        assert!(fs::commit(write).is_err());
    }
    let write = begin();
    assert!(matches!(write.append(&vec![0; (16 << 20) + 1]), Err(Error::Invalid(_))));
    assert!(fs::commit(write).is_err());
    assert_eq!(fs::read_file(&path).unwrap(), "abcd");
    assert_eq!(fs::source_version_of(&path).unwrap(), v);
}

#[test]
fn unsaved_target_edits_block_both_begin_and_commit() {
    let mock = MockHost::install().with_capabilities(&["fs.read:/logs", "fs.write:/logs"]);
    let path = "/logs/log";
    mock.add_external_file(path, "before");
    mock.open_editor(path, "text", "before", &[]);
    let v = fs::source_version_of(path).unwrap();
    let write = fs::begin_write(path, &v.revision, path).unwrap();
    mock.type_in_editor("more");
    assert!(matches!(fs::commit(write), Err(Error::Invalid(_))));
    assert!(matches!(fs::begin_write(path, &v.revision, path), Err(Error::Invalid(_))));
    assert_eq!(fs::read_bytes(path).unwrap(), b"before");
}
