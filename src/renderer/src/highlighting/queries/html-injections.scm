; A declared language takes precedence over the host's default for a script.
((script_element
  (start_tag
    (attribute
      (attribute_name) @_key
      (quoted_attribute_value (attribute_value) @injection.language)))
  (raw_text) @injection.content)
  (#any-of? @_key "lang" "type"))

((style_element
  (start_tag
    (attribute
      (attribute_name) @_key
      (quoted_attribute_value (attribute_value) @injection.language)))
  (raw_text) @injection.content)
  (#any-of? @_key "lang" "type"))
