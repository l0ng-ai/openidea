//! Out-of-memory detection for the Node.js-based Python language servers
//! (`basedpyright` and `pyright`): when Node.js exhausts its heap it aborts
//! after printing a fatal message to stderr, and the generic restart brings
//! the server back. This adds a one-time notice pointing at the memory limit.

/// The Python language servers in `languages/python.toml` that run on Node.js.
pub(crate) const SERVERS: [&str; 2] = ["basedpyright", "pyright"];
/// Node.js prints this at the end of its fatal heap-exhaustion message, both
/// as `Reached heap limit` and, on older versions, as
/// `Ineffective mark-compacts near heap limit`. A generic "out of memory" from
/// another failure does not contain it.
pub(crate) const HEAP_OUT_OF_MEMORY: &str = "JavaScript heap out of memory";
/// Shown once per session; the UI adds a button that opens the Language Servers settings.
pub(crate) const OUT_OF_MEMORY: &str = "The Python language server stopped because it reached its memory limit and is restarted, so code intelligence may pause. If this happens again, raise Node.js's memory limit, for example with NODE_OPTIONS=--max-old-space-size=4096 in the server's environment.";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_heap_out_of_memory_messages_carry_the_marker() {
        for line in [
            "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory",
            "FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory",
        ] {
            assert!(line.contains(HEAP_OUT_OF_MEMORY), "{line}");
        }
    }

    #[test]
    fn other_stderr_does_not_carry_the_marker() {
        for line in [
            "",
            "TypeError: Cannot read properties of undefined (reading 'protocol')",
            "fatal: out of memory",
            "The Java language server stopped because it reached its memory limit",
        ] {
            assert!(!line.contains(HEAP_OUT_OF_MEMORY), "{line}");
        }
    }
}
