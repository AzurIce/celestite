(subject) @markup.heading
(comment) @comment
(header) @keyword
(branch) @type
(commit) @constant
(path) @string.special.path
(change kind: "new file" @diff.plus)
(change kind: "deleted" @diff.minus)
(change kind: ["modified" "renamed"] @diff.delta)
(trailer_key) @keyword
(trailer_value) @string
(scissors) @punctuation.special
