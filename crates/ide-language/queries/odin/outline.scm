; The name of a declaration is its first identifier; `@(...)` attributes may come before it.
(procedure_declaration . (identifier) @name (procedure (parameters) @detail)) @def.function
(procedure_declaration . (attributes) . (identifier) @name (procedure (parameters) @detail)) @def.function
(overloaded_procedure_declaration . (identifier) @name) @def.function
(overloaded_procedure_declaration . (attributes) . (identifier) @name) @def.function
(struct_declaration . (identifier) @name) @def.struct
(struct_declaration . (attributes) . (identifier) @name) @def.struct
(union_declaration . (identifier) @name) @def.struct
(union_declaration . (attributes) . (identifier) @name) @def.struct
(bit_field_declaration . (identifier) @name) @def.struct
(bit_field_declaration . (attributes) . (identifier) @name) @def.struct
(enum_declaration . (identifier) @name) @def.enum
(enum_declaration . (attributes) . (identifier) @name) @def.enum
(enum_declaration "{" . (identifier) @name @def.enum_member)
(enum_declaration "," . (identifier) @name @def.enum_member)
(field . (identifier) @name @def.field)
; `x, y: f32` declares two fields.
(field "," . (identifier) @name @def.field)
(source_file (const_declaration . (identifier) @name) @def.constant)
(source_file (const_declaration . (attributes) . (identifier) @name) @def.constant)
(source_file (const_type_declaration . (identifier) @name) @def.constant)
(source_file (variable_declaration . (identifier) @name) @def.variable)
(source_file (var_declaration . (identifier) @name) @def.variable)
(source_file (var_declaration . (attributes) . (identifier) @name) @def.variable)
