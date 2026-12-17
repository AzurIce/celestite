["module" "go" "toolchain" "require" "replace" "exclude" "retract" "tool" "ignore"] @keyword
["(" ")" "[" "]"] @punctuation.bracket
"=>" @operator
[(module_path) (tool)] @module
(file_path) @string.special.path
[(go_version) (version) (toolchain_name)] @string
(comment) @comment
