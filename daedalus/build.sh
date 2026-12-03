#!/usr/bin/env bash
# Builds the browser engine and puts it beside the page.
#
# Everything this produces is a plain file. The host it goes to serves files and
# nothing else -- no build step, no directory listing, no headers to set -- so
# what is here is what runs.
set -eu
cd "$(dirname "$0")/.."
cargo build --release --lib --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/daedalus.wasm web/daedalus.wasm
echo "web/daedalus.wasm  $(du -h web/daedalus.wasm | cut -f1)"
echo
echo "to upload: everything in web/, plus"
echo "  weights/champ.daed   the network, named exactly that"
echo "  puzzles/             the puzzle files and manifest.json"
