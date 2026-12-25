//! A table that finds files by what their rows already hold, so no name is stored twice.

use crate::data::HotFiles;
use hashbrown::HashTable;
use std::hash::{BuildHasher, RandomState};

/// The file slots by file name. A slot's name is read from its row, so a slot leaves the
/// table while its row is still live.
#[derive(Default)]
pub(crate) struct NameTable {
    /// The slot of each name that one file has, hashed by that name.
    single: HashTable<u32>,
    /// The slots of each name that a second file joined, until its last file goes. Never
    /// empty; the name is read from the row of the first slot.
    shared: HashTable<Vec<u32>>,
    hasher: RandomState,
}

impl NameTable {
    pub(crate) fn slots(&self, name: &str, files: &HotFiles) -> &[u32] {
        let hash = self.hasher.hash_one(name);
        if let Some(slots) = self.shared.find(hash, |slots| files.name(slots[0]) == name) {
            return slots;
        }
        self.single.find(hash, |&slot| files.name(slot) == name).map_or(&[], std::slice::from_ref)
    }

    pub(crate) fn add(&mut self, slot: u32, files: &HotFiles) {
        let name = files.name(slot);
        let hash = self.hasher.hash_one(name);
        if let Some(slots) = self.shared.find_mut(hash, |slots| files.name(slots[0]) == name) {
            slots.push(slot);
            return;
        }
        let hasher = &self.hasher;
        match self.single.find_entry(hash, |&other| files.name(other) == name) {
            Ok(entry) => {
                let (first, _) = entry.remove();
                self.shared.insert_unique(hash, vec![first, slot], |slots| hasher.hash_one(files.name(slots[0])));
            }
            Err(_) => {
                self.single.insert_unique(hash, slot, |&other| hasher.hash_one(files.name(other)));
            }
        }
    }

    pub(crate) fn remove(&mut self, slot: u32, files: &HotFiles) {
        let name = files.name(slot);
        let hash = self.hasher.hash_one(name);
        if let Ok(mut entry) = self.shared.find_entry(hash, |slots| files.name(slots[0]) == name) {
            let slots = entry.get_mut();
            if let Some(pos) = slots.iter().position(|&s| s == slot) {
                slots.swap_remove(pos);
            }
            // At once: the name is read from the first slot.
            if slots.is_empty() {
                entry.remove();
            }
        } else if let Ok(entry) = self.single.find_entry(hash, |&s| s == slot) {
            entry.remove();
        }
    }

    pub(crate) fn shrink(&mut self, files: &HotFiles) {
        let hasher = &self.hasher;
        self.single.shrink_to_fit(|&slot| hasher.hash_one(files.name(slot)));
        for slots in self.shared.iter_mut() {
            slots.shrink_to_fit();
        }
        self.shared.shrink_to_fit(|slots| hasher.hash_one(files.name(slots[0])));
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.single.len() + self.shared.len()
    }

    #[cfg(test)]
    pub(crate) fn capacity(&self) -> usize {
        self.single.capacity() + self.shared.capacity()
    }
}
