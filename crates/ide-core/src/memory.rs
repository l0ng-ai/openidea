//! Returning freed heap pages to the OS.

use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Like [`release_free_pages`], on a background thread once 2 s pass without another call:
/// closing a project or a batch of tabs frees memory in bursts, released once.
pub fn release_free_pages_soon() {
    static DUE: Mutex<Option<Instant>> = Mutex::new(None);
    debounce(&DUE, Duration::from_secs(2), release_free_pages);
}

/// Runs `run` on a background thread once `delay` passes after the last call.
fn debounce(due: &'static Mutex<Option<Instant>>, delay: Duration, run: fn()) {
    let idle = due.lock().unwrap().replace(Instant::now() + delay).is_none();
    if idle {
        std::thread::spawn(move || {
            loop {
                let mut slot = due.lock().unwrap();
                let left = slot.map_or(Duration::ZERO, |at| at.saturating_duration_since(Instant::now()));
                if left.is_zero() {
                    *slot = None;
                    drop(slot);
                    return run();
                }
                drop(slot);
                std::thread::sleep(left);
            }
        });
    }
}

/// Hands pages the allocator has freed but kept back to the OS. Call after a burst of
/// short-lived allocations (a full index scan); until then they still count towards the
/// process's memory footprint.
pub fn release_free_pages() {
    #[cfg(target_os = "macos")]
    {
        unsafe extern "C" {
            fn malloc_zone_pressure_relief(zone: *mut std::ffi::c_void, goal: usize) -> usize;
        }
        // SAFETY: a null zone covers every zone; a zero goal releases as much as possible.
        unsafe { malloc_zone_pressure_relief(std::ptr::null_mut(), 0) };
    }
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    // SAFETY: malloc_trim only returns free memory to the OS.
    unsafe {
        libc::malloc_trim(0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

    static DUE: Mutex<Option<Instant>> = Mutex::new(None);
    static RUNS: AtomicUsize = AtomicUsize::new(0);

    fn count() {
        RUNS.fetch_add(1, SeqCst);
    }

    #[test]
    fn a_burst_of_calls_runs_once_after_the_delay() {
        // Timing-based: a loaded CI machine can oversleep, so each check allows for that.
        let delay = Duration::from_millis(500);
        let (mut last, mut widest_gap) = (None::<Instant>, Duration::ZERO);
        for _ in 0..5 {
            debounce(&DUE, delay, count);
            let now = Instant::now();
            widest_gap = widest_gap.max(last.map_or(Duration::ZERO, |l| now - l));
            last = Some(now);
            std::thread::sleep(Duration::from_millis(20));
        }
        if last.unwrap().elapsed() < delay {
            assert_eq!(RUNS.load(SeqCst), 0, "ran before the delay passed");
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        while RUNS.load(SeqCst) == 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        // A second run would come within another delay.
        std::thread::sleep(delay);
        if widest_gap < delay {
            assert_eq!(RUNS.load(SeqCst), 1);
        } else {
            assert!(RUNS.load(SeqCst) >= 1);
        }
        release_free_pages_soon();
    }
}
