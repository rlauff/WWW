# The site

Everything here is a static file. There is no build step on the server, no
directory listing, and no header to set — which is why the engine is compiled to
wasm and runs in the visitor's browser, and why the puzzles are listed in a
manifest rather than discovered.

## What to upload

    index.html          the page
    focus.css           responsive Focus layout
    focus-ui.js         Play, Study and Puzzles views
    engine-client.js    asynchronous browser-to-worker bridge
    engine-worker.js    serialized commands and live-analysis scheduler
    app.js              wasm and network search, executed in the worker
    net.js              the network: WebGPU, and a cpu reference behind it
    daedalus.wasm       the engine, built by ./build.sh
    verify.html         checks this build against the native engine, in a browser
    puzzles/            manifest.json and one file per puzzle
    weights/champ.daed  the network, under exactly that name

`weights/champ.daed` is the only name the page looks for. It cannot search the
folder — the host has no directory listing — so a file called anything else is
a page with no network.

## Rebuilding

    ./web/build.sh                                  the wasm module
    python3 train/publish_puzzles.py puzzles.jsonl --out web/puzzles

`publish_puzzles.py` names each file after its own contents, so re-running it on
an unchanged harvest rewrites nothing, and a puzzle dropped from the JSONL
disappears from the manifest.

## Checking it

Open `verify.html` on the site. It runs five things in the visitor's own
browser: a search with no network (whose result is the native engine's, exactly
— move `U`, 3167 simulations, 399946 nodes, value 0.1657), whether WebGPU is
available, the weight file, the card against the cpu reference on one position,
and a whole move driven end to end.

`node web/check.mjs` does the same from the command line, against the cpu
reference. It needs `web/weights/champ.daed` present.

## What is where

The engine is the same Rust the desktop build uses. `src/session.rs` holds the
commands and is compiled into both; `src/wasmapi.rs` is the browser's way in,
and `src/wasmclock.rs` gives that target a clock, which it otherwise has none of.

The search cannot be one call in a browser: the card is reached through
promises, and wasm cannot wait on one without headers this host does not allow.
So the page drives it — gather a batch, evaluate it, hand it back — through
`mcts::Pending`. The result is the same tree the native search builds, which is
what `verify.html` is checking when it compares node counts.

## Focus interface and live analysis

Play, Study and Puzzles share the same board and game. Study shows live candidates,
optional prediction layers, move history and full-game review. Puzzles turn off live
analysis when opened so solving does not reveal the answer. Live analysis is near
the top of the tool column, with clickable candidates and a visible full-game
analysis toolbar. Analysis, Moves and Setup share one tabbed workspace so panels
do not stack down the page. The Analysis tab shows the top five candidates; board
layers and setup controls remain available on demand. Blue marks the engine's choice; alternatives use
the move history's green-to-red loss scale. Board labels show each move's visit
count. The candidate table also shows the deepest completed search line through
that move in plies, including the move itself. MCTS explores lines unevenly, so
this is maximum explored depth rather than a uniform depth guarantee. The full-game budget is separately labeled simulations per
position. Live updates replace only board decoration, keeping move targets alive
between pressing and releasing the pointer. Importing a game is
available through Load game in the header.

Flip turns the board around, for reading a position from the other side. It sits
in the controls under the board, so it is there in all three sections, and the
choice is remembered per browser. The rotation is a transform on the svg, so the
drawing code is untouched: every cell, wall and pawn carries its own click
handler and the browser hit-tests the rotated elements. File and rank labels turn
with the board and the two player strips swap ends. Player one is coral, player
two blue; the error and warning reds are their own literals and do not follow
those tokens.

The browser engine now runs in a dedicated worker. This needs no cross-origin
isolation headers or server build step. Upload the new JavaScript and CSS files
alongside `index.html`; keep `app.js` and `net.js` too. `verify.html` still uses
`app.js` directly to verify its low-level wasm interface.

Analysis loads the network on activation and reports loading, waiting, ready and
error states. Retry recovers failed downloads without reloading the page. CPU
fallback evaluates one position at a time in the worker; it keeps the UI responsive
but is still much slower than a hardware GPU. Search and prediction requests share
a serialized queue, and network batches are chunked to fit evaluator buffers.

To run UI regression checks with Playwright installed:

    python3 -m http.server 8765 --directory web
    node web/tests/ui-check.cjs
    node web/tests/flip-check.cjs

Set `DAEDALUS_TEST_URL` for a different server and `PLAYWRIGHT_MODULE` for a custom
Playwright module path. The browser tests use the real wasm engine and a small,
deterministic evaluator fixture to test download failures, retry, concurrent
predictions, toggles while busy, puzzle transitions, full analysis and responsive
layouts. `node web/check.mjs` independently checks the real network math.
