; A tag-based component is a run of sibling tags, so the component is the whole file.
(program
  .
  (cf_component_open_tag
    (cf_tag_attributes
      (cf_attribute
        (cf_attribute_name) @_key
        (quoted_cf_attribute_value (attribute_value) @name))))
  (#match? @_key "(?i)^name$")) @def.class
(program
  .
  (cf_component_open_tag
    (cf_tag_attributes
      (cf_attribute
        (cf_attribute_name) @_key
        (quoted_cf_attribute_value (attribute_value) @name))))
  (#match? @_key "(?i)^displayname$")) @def.class
(program . (cf_component_open_tag) @name) @def.class
((cf_function_tag
  (cf_attribute
    (cf_attribute_name) @_key
    (quoted_cf_attribute_value (attribute_value) @name))) @def.function
  (#match? @_key "(?i)^name$"))
((cf_selfclose_tag
  (cf_attribute
    (cf_attribute_name) @_key
    (quoted_cf_attribute_value (attribute_value) @name))) @def.property
  (#match? @def.property "(?i)^<cfproperty\\b")
  (#match? @_key "(?i)^name$"))
