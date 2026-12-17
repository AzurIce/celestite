(tag_name) @keyword
(type) @type
(tag
  (tag_name) @_tag
  [(identifier) @variable.parameter
   (optional_identifier (identifier) @variable.parameter)]
  (#any-of? @_tag "@param" "@property" "@prop"))
