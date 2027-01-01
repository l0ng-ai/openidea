//! Shared accounting for native work outside the JS allocator.
use ide_core::{CancellationToken, IdeError, IdeResult};
use std::cell::Cell;
use std::io::Read;
use std::path::Path;
use std::time::Instant;

pub(crate) const MAX_BYTES: usize = 64 << 20;

pub(crate) struct Budget {
    pub cancel: CancellationToken,
    pub deadline: Cell<Option<Instant>>,
    remaining: Cell<usize>,
    exhausted: Cell<bool>,
}

impl Default for Budget {
    fn default() -> Self {
        Self::unlimited(&CancellationToken::new())
    }
}

impl Budget {
    pub fn new(cancel: &CancellationToken) -> Self {
        Self {
            cancel: cancel.clone(),
            deadline: Cell::new(None),
            remaining: Cell::new(MAX_BYTES),
            exhausted: Cell::new(false),
        }
    }

    pub fn unlimited(cancel: &CancellationToken) -> Self {
        Self { remaining: Cell::new(usize::MAX), ..Self::new(cancel) }
    }

    // Native scratch space is freed on return. QuickJS accounts for the result.
    pub fn temporary<T>(&self, work: impl FnOnce() -> T) -> T {
        let before = self.remaining.get();
        let result = work();
        self.remaining.set(before);
        result
    }

    pub fn active(&self) -> bool {
        !self.exhausted.get() && !self.cancel.is_cancelled() && self.deadline.get().is_none_or(|at| Instant::now() < at)
    }

    pub fn check(&self) -> IdeResult<()> {
        if self.cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if self.deadline.get().is_some_and(|at| Instant::now() >= at) {
            return Err(IdeError::invalid("pre-request script: timed out after 500 ms"));
        }
        if self.exhausted.get() {
            return Err(IdeError::invalid("pre-request script: out of memory (64 MB native work limit)"));
        }
        Ok(())
    }

    pub fn charge(&self, bytes: usize) -> bool {
        if !self.active() {
            return false;
        }
        if self.remaining.get() == usize::MAX {
            return true;
        }
        if let Some(left) = self.remaining.get().checked_sub(bytes) {
            self.remaining.set(left);
            true
        } else {
            self.exhausted.set(true);
            false
        }
    }

    pub fn release(&self, bytes: usize) {
        self.remaining.set(self.remaining.get().saturating_add(bytes).min(MAX_BYTES));
    }

    pub fn read(&self, path: &Path) -> IdeResult<Vec<u8>> {
        self.read_limited(path, u64::MAX)
    }

    pub fn read_limited(&self, path: &Path, limit: u64) -> IdeResult<Vec<u8>> {
        self.check()?;
        let error = |e| IdeError::not_found(format!("cannot read {}: {e}", path.display()));
        let meta = path.metadata().map_err(error)?;
        if !meta.is_file() {
            return Err(IdeError::invalid(format!("{} is not a regular file", path.display())));
        }
        let check_size = |size| {
            if size > limit {
                return Err(IdeError::invalid(format!(
                    "{} is too large to open ({} MiB)",
                    path.display(),
                    size / (1024 * 1024)
                )));
            }
            Ok(())
        };
        check_size(meta.len())?;
        if meta.len() > self.remaining.get() as u64 {
            self.exhausted.set(true);
            self.check()?;
        }
        let mut file = std::fs::File::open(path).map_err(error)?;
        let mut out = Vec::new();
        let mut buf = [0; 32768];
        loop {
            self.check()?;
            let n = file.read(&mut buf).map_err(error)?;
            if !self.charge(n) {
                self.check()?;
            }
            if n == 0 {
                return Ok(out);
            }
            check_size(out.len() as u64 + n as u64)?;
            out.extend_from_slice(&buf[..n]);
        }
    }
}
