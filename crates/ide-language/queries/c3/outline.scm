(func_definition
  (func_header method_type: (_) name: (ident) @name)
  (func_param_list) @detail) @def.method

(func_definition
  (func_header name: (ident) @name)
  (func_param_list) @detail) @def.function

(global_declaration
  (func_declaration
    (func_header name: (ident) @name)
    (func_param_list) @detail)) @def.function

(interface_func_declaration
  (func_declaration
    (func_header name: (ident) @name)
    (func_param_list) @detail)) @def.function

(struct_declaration name: (type_ident) @name) @def.struct

(bitstruct_declaration name: (type_ident) @name) @def.struct

(interface_declaration name: (type_ident) @name) @def.interface

(enum_declaration name: (type_ident) @name) @def.enum

(constdef_declaration name: (type_ident) @name) @def.enum

(typedef_declaration name: (type_ident) @name) @def.type

(alias_declaration name: (type_ident) @name) @def.type

(alias_declaration name: (const_ident) @name) @def.constant

(alias_declaration name: (ident) @name) @def.variable

(macro_declaration
  (macro_header name: (_) @name)
  (macro_param_list) @detail) @def.macro

(struct_member_declaration
  (identifier_list [(ident) (ct_ident)] @name @def.field))

(bitstruct_member_declaration type: (_) . (ident) @name @def.field)

(enum_constant name: (const_ident) @name @def.enum_member)

(source_file
  (global_declaration
    (const_declaration name: (const_ident) @name) @def.constant))

(source_file
  (global_declaration
    (declaration name: [(ident) (ct_ident)] @name)) @def.variable)

(source_file
  (global_declaration
    (declaration (identifier_list [(ident) (ct_ident)] @name @def.variable))))
