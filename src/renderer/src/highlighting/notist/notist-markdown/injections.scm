(fenced_code_block (info_string (language) @injection.language) (code_fence_content) @injection.content)
((html_block) @injection.content (#set! injection.language "html"))
; Keep the heading prefix in the injected range. The inline scanner sees
; column zero at the start of each range, even in the middle of a line.
([
  (paragraph (inline) @injection.content)
  (atx_heading) @injection.content
  (pipe_table_cell) @injection.content
  (notist_block) @injection.content
 ]
 (#set! injection.language "notist_markdown_inline")
 (#set! injection.include-children))
