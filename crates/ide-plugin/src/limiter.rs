use crate::Limits;
use wasmtime::{Error, ResourceLimiter, Result};

pub(crate) struct PluginLimiter {
    memory_budget: usize,
    memory_used: usize,
    table_budget: usize,
    table_used: usize,
}

impl PluginLimiter {
    pub(crate) fn new(limits: &Limits) -> Self {
        Self { memory_budget: limits.memory_bytes, memory_used: 0, table_budget: limits.table_elements, table_used: 0 }
    }
}

fn grow(
    resource: &str,
    used: &mut usize,
    budget: usize,
    current: usize,
    desired: usize,
    maximum: Option<usize>,
) -> Result<bool> {
    if let Some(max) = maximum.filter(|&max| desired > max) {
        return Err(Error::msg(format!("{resource}: requested {desired}, current {current}, declared maximum {max}")));
    }
    let delta = desired.saturating_sub(current);
    if delta > budget - *used {
        return Err(Error::msg(format!(
            "{resource}: requested {desired}, current {current}, plugin total {used}, limit {budget}"
        )));
    }
    *used += delta;
    Ok(true)
}

impl ResourceLimiter for PluginLimiter {
    fn memory_growing(&mut self, current: usize, desired: usize, maximum: Option<usize>) -> Result<bool> {
        grow("memory bytes", &mut self.memory_used, self.memory_budget, current, desired, maximum)
    }

    fn table_growing(&mut self, current: usize, desired: usize, maximum: Option<usize>) -> Result<bool> {
        grow("table elements", &mut self.table_used, self.table_budget, current, desired, maximum)
    }

    // Wasmtime can report failure without a matching growth request, so blindly rolling back
    // could undercount usage. Both failures trap and discard the store. Returning Ok(()) would
    // require tracking which reservation to roll back.
    fn memory_grow_failed(&mut self, error: Error) -> Result<()> {
        Err(error.context("failed to grow plugin memory"))
    }

    fn table_grow_failed(&mut self, error: Error) -> Result<()> {
        Err(error.context("failed to allocate plugin table elements"))
    }

    fn instances(&self) -> usize {
        32
    }

    fn tables(&self) -> usize {
        64
    }

    fn memories(&self) -> usize {
        8
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wasmtime::{Engine, Instance, Module, Store};

    const PAGES_PER_MIB: i32 = 16;

    fn store() -> Store<PluginLimiter> {
        let mut store = Store::new(&Engine::default(), PluginLimiter::new(&Limits::default()));
        store.limiter(|d| d);
        store
    }

    fn instantiate(store: &mut Store<PluginLimiter>, pages: i32) -> wasmtime::Result<Instance> {
        let wasm = wat::parse_str(format!(
            r#"(module
                (memory $a {pages})
                (memory $b {pages})
                (table 0 funcref)
                (func (export "grow_a") (param i32) (result i32)
                    local.get 0 memory.grow $a)
                (func (export "grow_b") (param i32) (result i32)
                    local.get 0 memory.grow $b)
                (func (export "grow_table") (param i32) (result i32)
                    ref.null func local.get 0 table.grow 0))"#
        ))
        .unwrap();
        let module = Module::new(store.engine(), wasm).unwrap();
        Instance::new(store, &module, &[])
    }

    #[test]
    fn memory_growth_shares_store_budget() {
        let mut store = store();
        let instance = instantiate(&mut store, 1).unwrap();
        let grow_a = instance.get_typed_func::<i32, i32>(&mut store, "grow_a").unwrap();
        let grow_b = instance.get_typed_func::<i32, i32>(&mut store, "grow_b").unwrap();
        let delta = 200 * PAGES_PER_MIB - 1;
        assert_eq!(grow_a.call(&mut store, delta).unwrap(), 1);
        assert!(grow_b.call(&mut store, delta).is_err());
    }

    #[test]
    fn initial_memory_sizes_share_store_budget() {
        assert!(instantiate(&mut store(), 129 * PAGES_PER_MIB).is_err());
    }

    #[test]
    fn initial_table_sizes_and_growth_share_store_budget() {
        let limits = Limits { table_elements: 5, ..Limits::default() };
        let engine = Engine::default();
        let instantiate_tables = |second: u32| {
            let mut store = Store::new(&engine, PluginLimiter::new(&limits));
            store.limiter(|d| d);
            let wasm = wat::parse_str(format!(
                r#"(module
                    (table 3 funcref)
                    (table (export "second") {second} funcref))"#
            ))
            .unwrap();
            let module = Module::new(&engine, wasm).unwrap();
            Instance::new(&mut store, &module, &[]).map(|instance| (store, instance))
        };
        assert!(instantiate_tables(3).is_err());

        let (mut store, instance) = instantiate_tables(1).unwrap();
        let table = instance.get_table(&mut store, "second").unwrap();
        assert_eq!(table.grow(&mut store, 1, wasmtime::Ref::Func(None)).unwrap(), 1);
        assert!(table.grow(&mut store, 1, wasmtime::Ref::Func(None)).is_err());
    }

    #[test]
    fn memory_grow_failure_traps() {
        let mut limiter = PluginLimiter::new(&Limits::default());
        assert!(limiter.memory_grow_failed(Error::msg("memory growth failed")).is_err());
    }

    #[test]
    fn table_grow_failure_traps() {
        let mut limiter = PluginLimiter::new(&Limits::default());
        assert!(limiter.table_grow_failed(Error::msg("table growth failed")).is_err());
    }

    #[test]
    fn large_table_growth_is_rejected_before_allocation() {
        let mut store = store();
        let instance = instantiate(&mut store, 1).unwrap();
        let grow = instance.get_typed_func::<i32, i32>(&mut store, "grow_table").unwrap();
        let delta = 1 << 28;
        // Check the request before letting Wasmtime allocate 2 GiB of pointers.
        assert!(
            store.data_mut().table_growing(0, delta, None).is_err(),
            "expected {delta} elements to exceed the {}-element budget",
            store.data().table_budget
        );
        assert!(grow.call(&mut store, delta as i32).is_err());
    }

    #[test]
    fn denied_memory_growth_returns_err() {
        let mut store = store();
        let instance = instantiate(&mut store, 1).unwrap();
        let grow = instance.get_typed_func::<i32, i32>(&mut store, "grow_a").unwrap();
        assert!(grow.call(&mut store, 256 * PAGES_PER_MIB).is_err());
    }
}
