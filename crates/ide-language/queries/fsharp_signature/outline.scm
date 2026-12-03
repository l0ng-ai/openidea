(namespace name: (_) @name) @def.namespace
(named_module name: (_) @name) @def.module
(module_defn . (identifier) @name) @def.module
(module_defn (access_modifier) . (identifier) @name) @def.module

(record_type_defn (type_name type_name: (_) @name)) @def.struct
(union_type_defn (type_name type_name: (_) @name)) @def.enum
(enum_type_defn (type_name type_name: (_) @name)) @def.enum
(interface_type_defn (type_name type_name: (_) @name)) @def.interface
(anon_type_defn (type_name type_name: (_) @name)) @def.class
(type_abbrev_defn (type_name type_name: (_) @name)) @def.type
(delegate_type_defn (type_name type_name: (_) @name)) @def.type
(type_declaration (type_name type_name: (_) @name)) @def.type
(exception_definition exception_name: (_) @name) @def.class

(member_defn "new" @name (curried_spec)) @def.constructor

(union_type_case (identifier) @name) @def.enum_member
(enum_type_case . (identifier) @name) @def.enum_member
(record_field (identifier) @name) @def.field

(value_definition (value_declaration_left (identifier_pattern . (long_identifier_or_op) @name)) (curried_spec (arguments_spec))) @def.function
(value_definition (value_declaration_left (identifier_pattern . (long_identifier_or_op) @name))) @def.variable
(member_defn (member_signature . (identifier) @name (curried_spec (arguments_spec)))) @def.method
(member_defn (member_signature . (identifier) @name)) @def.property
