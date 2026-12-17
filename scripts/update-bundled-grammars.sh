#!/usr/bin/env bash
# Refresh parsers built outside the tree-sitter-wasm package. This runs only
# when upgrading grammars. Development, tests and releases use the local files.
set -euo pipefail
out="$(dirname "$0")/../src/renderer/src/highlighting/vendor"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

build_grammar() {
  local id=$1 checksum=$2 url=$3 subdir=${4:-.}
  local dir="$tmp/$id"
  mkdir -p "$dir"
  curl --fail --silent --show-error --location "$url" -o "$tmp/$id.tgz"
  echo "$checksum  $tmp/$id.tgz" | sha256sum --check
  tar -xf "$tmp/$id.tgz" --strip-components=1 -C "$dir"
  tree-sitter build --wasm -o "$tmp/$id.wasm" "$dir/$subdir"
  chmod 644 "$tmp/$id.wasm"
}

build_grammar gitcommit 8483d01c4443a016961545bf520c841bbec9b6d927e12a94666ebc4bf0186327 \
  https://codeload.github.com/zed-industries/tree-sitter-git-commit/tar.gz/88309716a69dd13ab83443721ba6e0b491d37ee9
build_grammar gomod de080028f29c80b5ca16b8b5199a1ae5e19b04070160a74b7a9bfccf71a3c224 \
  https://codeload.github.com/camdencheek/tree-sitter-go-mod/tar.gz/2e886870578eeba1927a2dc4bd2e2b3f598c5f9a
build_grammar gowork ee92605883e6a61d38a58257a7775785df70b473ab584123901c026cbe9cc12b \
  https://codeload.github.com/zed-industries/tree-sitter-go-work/tar.gz/acb0617bf7f4fda02c6217676cc64acb89536dc7
build_grammar jsdoc 96d3273edc0d0e2b692b372c730953c5edbd3ea050aadd656e32cc20757e530f \
  https://registry.npmjs.org/tree-sitter-jsdoc/-/tree-sitter-jsdoc-0.25.0.tgz
build_grammar scss 347e3e2618dd424d37c58ced87106c2d6bebbb638a835b4834b7ba190e9d4fb6 \
  https://registry.npmjs.org/tree-sitter-scss/-/tree-sitter-scss-1.0.0.tgz
# The XML scanner from tree-sitter-wasm 2.0.5 traps on <a/>.
build_grammar xml ad50d410b9c05aa56a732984a0e2b376d47e9e4a34500331221d2161367eb148 \
  https://registry.npmjs.org/@tree-sitter-grammars/tree-sitter-xml/-/tree-sitter-xml-0.7.0.tgz xml

mkdir -p "$out"
cp "$tmp"/*.wasm "$out/"
