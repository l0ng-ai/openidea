use std::path::Path;

/// Directories with everything below them: sorted, and none below another. Paths
/// order by their components, so everything below a directory sorts right after it and before
/// any other path that follows it. The only member that can be a path or one of its ancestors
/// is therefore the last member that does not sort after that path.
pub struct Subtrees<'a>(Vec<&'a Path>);

impl<'a> Subtrees<'a> {
    pub fn new(dirs: impl IntoIterator<Item = &'a Path>) -> Self {
        let mut sorted: Vec<&Path> = dirs.into_iter().collect();
        sorted.sort_unstable();
        let mut roots: Vec<&Path> = Vec::with_capacity(sorted.len());
        for dir in sorted {
            if !roots.last().is_some_and(|root| dir.starts_with(root)) {
                roots.push(dir);
            }
        }
        Self(roots)
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn iter(&self) -> impl Iterator<Item = &'a Path> + '_ {
        self.0.iter().copied()
    }

    /// Whether `path` is one of the directories or below one.
    pub fn contains(&self, path: &Path) -> bool {
        let after = self.0.partition_point(|root| *root <= path);
        after > 0 && path.starts_with(self.0[after - 1])
    }
}
