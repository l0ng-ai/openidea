use ide_core::IdeResult;
use std::path::Path;

pub(super) fn persist_local(path: &Path, data: &[u8]) -> IdeResult<()> {
    let dir = path.parent().expect("registry paths have a parent");
    std::fs::create_dir_all(dir)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    std::io::Write::write_all(&mut tmp, data)?;
    ide_core::replace::persist(tmp, path)?;
    Ok(())
}
