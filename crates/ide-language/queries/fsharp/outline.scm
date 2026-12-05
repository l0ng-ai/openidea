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
(type_extension (type_name type_name: (_) @name)) @outline.extension
(exception_definition exception_name: (_) @name) @def.class

(additional_constr_defn "new" @name) @def.constructor

(union_type_case (identifier) @name) @def.enum_member
(enum_type_case . (identifier) @name) @def.enum_member
(record_field (identifier) @name) @def.field

; Members: `member this.Add`, `static member Zero`, `abstract Area`, `val X`, `member val Auto`.
(method_or_prop_defn name: (property_or_ident method: (identifier) @name) args: (_)) @def.method
(method_or_prop_defn name: (property_or_ident . (identifier) @name .) args: (_)) @def.method
(method_or_prop_defn name: (property_or_ident method: (identifier) @name)) @def.property
(method_or_prop_defn name: (property_or_ident . (identifier) @name .)) @def.property
(member_defn (property_or_ident (identifier) @name)) @def.property
(member_defn (member_signature . (identifier) @name (curried_spec (arguments_spec)))) @def.method
(member_defn (member_signature . (identifier) @name)) @def.property
(member_defn . (identifier) @name) @def.field

; `let` bindings of a module, namespace or type; locals stay out of the outline.
(file (declaration_expression (function_or_value_defn (function_declaration_left [(identifier) (op_identifier) (active_pattern)] @name)) @def.function))
(namespace (declaration_expression (function_or_value_defn (function_declaration_left [(identifier) (op_identifier) (active_pattern)] @name)) @def.function))
(named_module (declaration_expression (function_or_value_defn (function_declaration_left [(identifier) (op_identifier) (active_pattern)] @name)) @def.function))
(module_defn (declaration_expression (function_or_value_defn (function_declaration_left [(identifier) (op_identifier) (active_pattern)] @name)) @def.function))
(type_extension_elements (function_or_value_defn (function_declaration_left [(identifier) (op_identifier) (active_pattern)] @name)) @def.function)
(type_extension_elements (function_or_value_defn (value_declaration_left (identifier_pattern . (long_identifier_or_op) @name .))) @def.variable)
(file (declaration_expression (function_or_value_defn (value_declaration_left (identifier_pattern . (long_identifier_or_op) @name .))) @def.variable))
(namespace (declaration_expression (function_or_value_defn (value_declaration_left (identifier_pattern . (long_identifier_or_op) @name .))) @def.variable))
(named_module (declaration_expression (function_or_value_defn (value_declaration_left (identifier_pattern . (long_identifier_or_op) @name .))) @def.variable))
(module_defn (declaration_expression (function_or_value_defn (value_declaration_left (identifier_pattern . (long_identifier_or_op) @name .))) @def.variable))
