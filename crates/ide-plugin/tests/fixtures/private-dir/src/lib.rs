use openidea_plugin::{Context, Error, Invocation, NotificationLevel, Plugin, host, register_plugin};

#[derive(Default)]
struct PrivateDir {
    pending: Option<(String, String, host::fs::WriteSession)>,
}

impl Plugin for PrivateDir {
    fn activate(&mut self, _: &Context) -> Result<(), Error> {
        // Activation has no project or focused window.
        host::fs::plugin_dir().map(drop)
    }

    fn deactivate(&mut self) {
        let Some((source, revision, session)) = self.pending.take() else { return };
        let held = host::fs::commit(session);
        let fresh = host::fs::begin_write(&source, &revision, &source);
        let outcome = match (held, fresh) {
            (Err(Error::Invalid(_)), Err(Error::Cancelled)) => "discarded and blocked",
            _ => "unexpected write outcome",
        };
        host::notify(NotificationLevel::Info, "deactivate", outcome);
    }

    fn run_command(&mut self, id: &str, _: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        let dir = host::fs::plugin_dir()?;
        let path = format!("{dir}/fake-secret.txt");
        match id {
            "directory" => Ok(Some(dir)),
            "roundtrip" => {
                host::fs::write_file(&path, "fake private data\n")?;
                let bytes = host::fs::read_bytes(&path)?;
                host::fs::write_bytes(&format!("{dir}/cache.bin"), &bytes)?;
                if host::fs::stat(&path)?.size != bytes.len() as u64 || host::fs::read_dir(&dir)?.len() < 2 {
                    return Err("private filesystem roundtrip failed".into());
                }
                host::fs::read_file(&path).map(Some)
            }
            "large-cache" => {
                let bytes = vec![b'x'; 8 << 20];
                let mut total = 0;
                for index in 0..10 {
                    let file = format!("{dir}/cache-{index}.bin");
                    host::fs::write_bytes(&file, &bytes)?;
                    total += host::fs::stat(&file)?.size;
                }
                Ok(Some(total.to_string()))
            }
            "read" => host::fs::read_file(arg.unwrap_or(&path)).map(Some),
            "read-bytes" => host::fs::read_bytes(arg.unwrap_or(&path)).map(|data| Some(data.len().to_string())),
            "read-range" => {
                let (offset, rest) = arg.unwrap_or_default().split_once('\n').ok_or("missing offset")?;
                let (max, path) = rest.split_once('\n').ok_or("missing length or path")?;
                let offset = offset.parse().map_err(|_| "invalid offset")?;
                let max = max.parse().map_err(|_| "invalid length")?;
                let range = host::fs::read_range(path, offset, max)?;
                let head = &range.data[..range.data.len().min(4)];
                Ok(Some(format!("{} {} {} {head:?}", range.offset, range.size, range.data.len())))
            }
            "write" => host::fs::write_file(arg.unwrap_or(&path), "fake replacement\n").map(|()| None),
            "choose-save" => {
                host::pick_file("Save As", &openidea_plugin::FileDialog { save: true, name: None, filters: vec![] })
            }
            "replace-error" => {
                let (source, target) = arg.unwrap_or_default().split_once('\n').ok_or("missing source or target")?;
                let version = host::fs::source_version_of(source)?;
                let session = host::fs::begin_write(source, &version.revision, target)?;
                const NEEDLE: &[u8] = b"ERROR";
                let mut offset = 0;
                let start = loop {
                    let range = host::fs::read_range(source, offset, 1 << 20)?;
                    if range.size != version.size {
                        return Err("source size changed".into());
                    }
                    if let Some(index) = range.data.windows(NEEDLE.len()).position(|w| w == NEEDLE) {
                        break offset + index as u64;
                    }
                    if range.data.len() < NEEDLE.len() {
                        return Err("ERROR not found".into());
                    }
                    // Keep enough overlap to find a match straddling the next chunk.
                    offset += (range.data.len() - NEEDLE.len() + 1) as u64;
                };
                let end = start + NEEDLE.len() as u64;
                session.copy_range(0, start)?;
                session.append(b"WARNING")?;
                session.copy_range(end, version.size - end)?;
                host::fs::commit(session).map(|()| None)
            }
            "hold-write" => {
                let source = arg.ok_or("missing source")?;
                let version = host::fs::source_version_of(source)?;
                let session = host::fs::begin_write(source, &version.revision, source)?;
                session.append(b"partial")?;
                self.pending = Some((source.into(), version.revision, session));
                Ok(None)
            }
            "commit-held" => {
                let (_, _, session) = self.pending.take().ok_or("no held write")?;
                host::fs::commit(session).map(|()| None)
            }
            "open" => host::open_location(&path, 0, 0).map(|()| Some(path)),
            "process" => host::run_process("cat", &[path], None).map(|out| Some(out.stdout)),
            _ => Err(Error::NotFound(id.into())),
        }
    }
}

impl openidea_plugin::providers::Providers for PrivateDir {
    fn completion(
        &mut self,
        _: &openidea_plugin::providers::Document,
        _: openidea_plugin::Position,
        _: Option<&str>,
    ) -> Vec<openidea_plugin::providers::CompletionItem> {
        let Ok(dir) = host::fs::plugin_dir() else { return Vec::new() };
        let path = format!("{dir}/fake-secret.txt");
        let Ok(text) = host::fs::read_file(&path) else { return Vec::new() };
        // Providers may read their content but must not open an editor.
        if host::open_location(&path, 0, 0).is_ok() {
            return Vec::new();
        }
        vec![openidea_plugin::providers::CompletionItem::new(&text, openidea_plugin::providers::CompletionKind::Text)]
    }
}

register_plugin!(PrivateDir, providers);
