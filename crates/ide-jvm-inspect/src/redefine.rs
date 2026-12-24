//! Reloading classes the debugger's own compiler did not write.

use crate::{InspectFuture, VmTarget};
use std::path::PathBuf;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RedefinedClasses {
    /// The loaded classes among those given (`com.acme.Outer$Inner`).
    pub classes: Vec<String>,
    /// Why the JVM refused them, or the debugger's warning about frames still running old code.
    pub error: Option<String>,
}

pub trait ClassRedefiner: Send + Sync {
    /// Reloads `files` (`.class` files) into the VM, running or suspended.
    fn redefine<'a>(&'a self, target: &'a VmTarget, files: &'a [PathBuf]) -> InspectFuture<'a, RedefinedClasses>;
}
