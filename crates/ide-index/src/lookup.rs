//! A table that finds files by what their rows already hold, so no name is stored twice.

use crate::data::HotFiles;
use hashbrown::HashTable;
use std::hash::{BuildHasher, RandomState};

/// The slots of one name, with the name's hash: growing or shrinking a table reads no names.
struct Hashed<S> {
    hash: u32,
    slots: S,
}

impl<S> Hashed<S> {
    fn spread(&self) -> u64 {
        spread(self.hash)
    }
}

/// The hash a table works with. It takes the bucket from the low bits and a tag from the top
/// ones, so both halves hold `hash`.
fn spread(hash: u32) -> u64 {
    (u64::from(hash) << 32) | u64::from(hash)
}

/// The file slots by file name. A slot's name is read from its row, so a slot leaves the
/// table while its row is still live.
#[derive(Default)]
pub(crate) struct NameTable {
    /// The slot of each name that one file has.
    single: HashTable<Hashed<u32>>,
    /// The slots of each name that several files have, so never fewer than two. The name is read
    /// from the row of the first slot.
    shared: HashTable<Hashed<Vec<u32>>>,
    hasher: RandomState,
}

impl NameTable {
    fn hash(&self, name: &str) -> u32 {
        self.hasher.hash_one(name) as u32
    }

    pub(crate) fn slots(&self, name: &str, files: &HotFiles) -> &[u32] {
        let hash = spread(self.hash(name));
        if let Some(entry) = self.shared.find(hash, |entry| files.name(entry.slots[0]) == name) {
            return &entry.slots;
        }
        self.single
            .find(hash, |entry| files.name(entry.slots) == name)
            .map_or(&[], |entry| std::slice::from_ref(&entry.slots))
    }

    pub(crate) fn add(&mut self, slot: u32, files: &HotFiles) {
        let name = files.name(slot);
        let hash = self.hash(name);
        if let Some(entry) = self.shared.find_mut(spread(hash), |entry| files.name(entry.slots[0]) == name) {
            entry.slots.push(slot);
            return;
        }
        match self.single.find_entry(spread(hash), |entry| files.name(entry.slots) == name) {
            Ok(entry) => {
                let (first, _) = entry.remove();
                let both = Hashed { hash, slots: vec![first.slots, slot] };
                self.shared.insert_unique(spread(hash), both, Hashed::spread);
            }
            Err(_) => {
                self.single.insert_unique(spread(hash), Hashed { hash, slots: slot }, Hashed::spread);
            }
        }
    }

    pub(crate) fn remove(&mut self, slot: u32, files: &HotFiles) {
        let name = files.name(slot);
        let hash = self.hash(name);
        if let Ok(mut entry) = self.shared.find_entry(spread(hash), |entry| files.name(entry.slots[0]) == name) {
            let slots = &mut entry.get_mut().slots;
            if let Some(pos) = slots.iter().position(|&s| s == slot) {
                slots.swap_remove(pos);
            }
            if let [last] = slots[..] {
                entry.remove();
                self.single.insert_unique(spread(hash), Hashed { hash, slots: last }, Hashed::spread);
            }
        } else if let Ok(entry) = self.single.find_entry(spread(hash), |entry| entry.slots == slot) {
            entry.remove();
        }
    }

    pub(crate) fn shrink(&mut self) {
        self.single.shrink_to_fit(Hashed::spread);
        for entry in self.shared.iter_mut() {
            entry.slots.shrink_to_fit();
        }
        self.shared.shrink_to_fit(Hashed::spread);
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.single.len() + self.shared.len()
    }

    /// The names that hold a list.
    #[cfg(test)]
    pub(crate) fn lists(&self) -> usize {
        self.shared.len()
    }

    /// The buckets allocated. `capacity()` leaves out those that removals used up.
    #[cfg(test)]
    pub(crate) fn buckets(&self) -> usize {
        self.single.num_buckets() + self.shared.num_buckets()
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_kept_hash_fills_the_bits_that_pick_the_bucket_and_the_tag() {
        assert_eq!(super::spread(0x8000_0001), 0x8000_0001_8000_0001);
    }
}
