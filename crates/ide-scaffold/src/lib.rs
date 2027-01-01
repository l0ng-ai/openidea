//! File › New Project: a catalog of project generators declared in `generators/*.toml`.
//! Each one writes built-in template files, runs a framework's official CLI, or
//! downloads the project a generation service (Spring Initializr, Quarkus, Micronaut)
//! builds, in any combination. See `engine` for how a project is created.

mod catalog;
mod dotnet_new;
mod engine;
mod maven_archetype;
mod model;
mod providers;
mod template;

pub use catalog::{
    ParsedGenerator, PluginPolicy, catalog, parse_plugin_generator, register_plugin_generator, set_plugin_policy,
    unregister_plugin_generator,
};
pub use engine::{Emit, create, create_new, free_name, name_error, needs_program, options, requirements, target_taken};
pub use model::{
    ChoiceOption, CreateRequest, Dependency, DependencyGroup, Field, FieldKind, GeneratorInfo, Requirement,
    ScaffoldEvent, Values,
};
pub use providers::spring_starters;
