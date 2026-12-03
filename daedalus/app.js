// The browser's engine: the same Rust, compiled to wasm, in place of the socket.
//
// The page is written against one seam -- a command string in, a JSON object
// out -- so this file only has to answer the same way `POST /cmd` does. When
// the wasm module is present it takes over; when it is not (running against the
// native server during development) `window.DAEDALUS_WASM` stays null and the
// page keeps talking HTTP. One index.html, both worlds.
//
// A NOTE ON THE ENGINE COUNT. The served page spawns three engine processes --
// one a side and one for analysis -- because a process is cheap. A tab is not:
// there is one wasm instance and one session in it. The page's role machinery
// is therefore pointed at the same session three times, and `broadcast` sends
// once instead of four times, which is what `DAEDALUS_WASM.single` says.

(function () {
  "use strict";

  const WASM_URL = "daedalus.wasm";

  let exports = null;
  let memory = null;
  let lastPanic = null;

  // The module's memory can be replaced when it grows, so the view is taken
  // fresh every time rather than cached. A stale view reads freed pages.
  const bytes = () => new Uint8Array(memory.buffer);
  const words = () => new DataView(memory.buffer);

  function put(text) {
    const encoded = new TextEncoder().encode(text);
    const ptr = exports.daed_alloc(encoded.length);
    bytes().set(encoded, ptr);
    return { ptr, len: encoded.length };
  }

  /// Reads a reply block: four bytes of length, then UTF-8, then hands it back.
  function take(ptr) {
    const len = words().getUint32(ptr, true);
    const text = new TextDecoder().decode(
      new Uint8Array(memory.buffer, ptr + 4, len));
    exports.daed_free(ptr, 4 + len);
    return text;
  }

  function trapped(error) {
    // A wasm trap arrives as a bare RuntimeError; the panic hook has already
    // recorded what it really was.
    const why = lastPanic ? lastPanic : (error && error.message) || String(error);
    lastPanic = null;
    return new Error(why);
  }

  function cmd(line) {
    const input = put(line);
    let out;
    try {
      out = exports.daed_cmd(input.ptr, input.len);
    } catch (error) {
      throw trapped(error);
    } finally {
      exports.daed_free(input.ptr, input.len);
    }
    const text = take(out);
    try {
      return JSON.parse(text);
    } catch (e) {
      return { ok: false, error: "the engine returned something that is not JSON: "
                                 + text.slice(0, 200) };
    }
  }

  function snapshot() {
    return JSON.parse(take(exports.daed_snapshot()));
  }

  async function start() {
    const imports = {
      env: {
        // The only thing the module asks the page for. wasm32-unknown-unknown
        // has no clock of its own; see src/wasmclock.rs.
        daedalus_now_ms: () => performance.now(),
        // A panic on this target is a bare `unreachable` trap: without this the
        // page would only ever learn that something went wrong, never what or
        // where. The message carries the file and line.
        daedalus_panic: (ptr, len) => {
          lastPanic = new TextDecoder().decode(new Uint8Array(memory.buffer, ptr, len));
          console.error("daedalus panicked: " + lastPanic);
        },
      },
    };
    let instance;
    const response = await fetch(WASM_URL);
    if (!response.ok) throw new Error("Could not load daedalus.wasm (HTTP " + response.status + ")");
    // arrayBuffer also works on static hosts with an incorrect wasm MIME type.
    instance = (await WebAssembly.instantiate(await response.arrayBuffer(), imports)).instance;
    exports = instance.exports;
    memory = exports.memory;

    // The worker owns scheduling. The standalone verification page never
    // starts a background loop that could race its manual search steps.

    // The driven search, for when a network is doing the evaluating. Each of
    // these is one step of the loop in `searchMove` below.
    const beginSearch = sims => exports.daed_search_begin(sims >>> 0) !== 0;
    const searchCount = () => exports.daed_search_count();
    function searchPlanes() {
      const ptr = exports.daed_search_planes();
      const count = words().getUint32(ptr, true);
      // Copied out rather than viewed: the next allocation can grow the
      // module's memory, and a view onto the old buffer is then detached.
      const planes = new Float32Array(
        memory.buffer.slice(ptr + 4, ptr + 4 + count * 4));
      exports.daed_free(ptr, 4 + count * 4);
      return planes;
    }
    function deliver(out) {
      const put = array => {
        if (!array || !array.length) return { ptr: 0, len: 0 };
        const ptr = exports.daed_alloc(array.length * 4);
        new Float32Array(memory.buffer, ptr, array.length).set(array);
        return { ptr, len: array.length };
      };
      const l = put(out.logits), v = put(out.values);
      const m = put(out.margins), s = put(out.sigmas);
      exports.daed_search_deliver(l.ptr, l.len, v.ptr, v.len,
                                  m.ptr, m.len, s.ptr, s.len);
      for (const b of [l, v, m, s]) if (b.ptr) exports.daed_free(b.ptr, b.len * 4);
    }
    const searchDone = () => exports.daed_search_done() !== 0;
    const searchFinish = (play, ms) =>
      JSON.parse(take(exports.daed_search_finish(play ? 1 : 0, ms >>> 0)));

    // --- the network ------------------------------------------------------
    //
    // Loaded on demand: the file is ninety odd megabytes and a visitor who only
    // wants to look at a puzzle should not pay for it. Once fetched it is kept
    // in IndexedDB, so the second visit is a disk read rather than a download.

    // Three networks, and EVERY path is written out in full right here. The web
    // host cannot list a directory, so nothing may be discovered at runtime:
    // if a file is not named literally in this table the page cannot reach it.
    const NETS = [
      {
        id: "small",
        path: "weights/small.daed",
        name: "Small",
        blurb: "runs on a CPU, phone included",
        needsGpu: false,
      },
      {
        id: "medium",
        path: "weights/medium.daed",
        name: "Medium",
        blurb: "for a weak GPU",
        needsGpu: true,
      },
      {
        id: "full",
        path: "weights/champ.daed",
        name: "Full",
        blurb: "full strength, wants a real GPU",
        needsGpu: true,
      },
    ];
    const NET_BY_ID = Object.create(null);
    for (const entry of NETS) NET_BY_ID[entry.id] = entry;
    const CHOICE_KEY = "daedalus.net";

    // Asked BEFORE anything is fetched, which is the whole point. The old code
    // learned there was no card by catching GpuNet.create() -- after paying for
    // a 142 MB download it could then only run at seconds a move. Probing first
    // means a visitor with no GPU fetches the small net instead, which is ~5 MB
    // and actually playable. Cached because requestAdapter is not free and both
    // the picker and the loader want the answer.
    let gpuProbe = null;
    function gpuUsable() {
      if (gpuProbe) return gpuProbe;
      gpuProbe = (async () => {
        try {
          if (!navigator.gpu) return false;
          const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
          return !!adapter;
        } catch (error) {
          return false;
        }
      })();
      return gpuProbe;
    }

    function storedChoice() {
      try {
        const saved = localStorage.getItem(CHOICE_KEY);
        return saved && NET_BY_ID[saved] ? saved : "";
      } catch (error) {
        return "";                  // private window, or site data blocked
      }
    }

    /// Which network to load: the visitor's own pick if they made one, else the
    /// biggest one the hardware can actually run.
    async function chooseNet() {
      const saved = storedChoice();
      if (saved) return NET_BY_ID[saved];
      return NET_BY_ID[(await gpuUsable()) ? "full" : "small"];
    }

    let chosen = null;              // the entry the current `net` was built from
    const DB_NAME = "daedalus", STORE = "weights";
    let net = null;                 // the evaluator, once it is up
    let netLoading = null;          // the promise, so two callers share one load
    let netNote = "";

    function idb() {
      return new Promise((resolve, reject) => {
        const open = indexedDB.open(DB_NAME, 1);
        open.onupgradeneeded = () => open.result.createObjectStore(STORE);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
    }

    async function cached(key) {
      try {
        const db = await idb();
        return await new Promise((resolve, reject) => {
          const ask = db.transaction(STORE, "readonly").objectStore(STORE).get(key);
          ask.onsuccess = () => resolve(ask.result || null);
          ask.onerror = () => reject(ask.error);
        });
      } catch (e) { return null; }     // private window, quota, no matter
    }

    async function keep(key, value) {
      try {
        const db = await idb();
        await new Promise((resolve, reject) => {
          const put = db.transaction(STORE, "readwrite").objectStore(STORE).put(value, key);
          put.onsuccess = () => resolve();
          put.onerror = () => reject(put.error);
        });
      } catch (e) { /* the next visit downloads again, which is not fatal */ }
    }

    async function weightBytes(entry, onProgress) {
      const url = entry.path;
      const stored = await cached(url);
      if (stored) { netNote = entry.name + " · from this browser's cache"; return stored; }
      const answer = await fetch(url, { signal: AbortSignal.timeout(60000) });
      if (!answer.ok) {
        throw new Error("no network at " + url + " (HTTP " + answer.status + ")");
      }
      // Streamed so the page can say how far along it is; a silent ninety
      // megabyte wait looks like a hang.
      const total = Number(answer.headers.get("content-length") || 0);
      const reader = answer.body && answer.body.getReader ? answer.body.getReader() : null;
      let bytes;
      if (!reader) {
        bytes = await answer.arrayBuffer();
      } else {
        const chunks = [];
        let seen = 0;
        for (;;) {
          const step = await reader.read();
          if (step.done) break;
          chunks.push(step.value);
          seen += step.value.length;
          if (onProgress) onProgress(seen, total);
        }
        const joined = new Uint8Array(seen);
        let at = 0;
        for (const chunk of chunks) { joined.set(chunk, at); at += chunk.length; }
        bytes = joined.buffer;
      }
      netNote = entry.name + " · downloaded";
      keep(url, bytes);
      return bytes;
    }

    function loadNetwork(onProgress) {
      if (net) return Promise.resolve(net);
      if (netLoading) return netLoading;
      netLoading = (async () => {
        const N = window.DAEDALUS_NET;
        if (!N) throw new Error("net-v3.js is not on the page");
        const entry = await chooseNet();
        chosen = entry;
        progress("loading", "Loading " + entry.name.toLowerCase() + " network…");
        const parsed = N.parseDaed(await weightBytes(entry, onProgress));
        progress("loading", "Preparing network…");
        try {
          net = await N.GpuNet.create(parsed, 16);
        } catch (error) {
          // No card, or the browser will not hand one over. The reference is
          // CORRECT but about six seconds a position, which at any sane time
          // budget means the search evaluates the root and nothing else. That
          // is not "a bit slower", it is a different program -- so it is said
          // plainly, here and on the page, rather than left to be inferred from
          // the moves.
          net = new N.CpuNet(parsed);
          net.slow = true;
          // Only the big nets are unplayable on a CPU. The small one is built for
          // exactly this case, so saying "far too slow to play well" about it
          // would be false and would send people looking for a problem.
          netNote = entry.needsGpu
            ? entry.name + " on the CPU, NO WEBGPU (" + error.message + ") — seconds a "
              + "move, far too slow to play well. Pick the small network instead."
            : entry.name + " on the CPU — built for this, no GPU needed";
        }
        progress("ready", net.slow && chosen.needsGpu
          ? "CPU fallback · analysis will be slower"
          : (chosen.name + " network ready"));
        return net;
      })().catch(error => { netLoading = null; throw error; });
      return netLoading;
    }

    /// One move, with the page driving the search and the card answering it.
    ///
    /// Never two at once: a driven search holds leaves on the tree that only
    /// its own `deliver` can hand back, and starting a second over the top of
    /// it corrupts the arena.
    let searching = false, stopRequested = false;
    const progress = (phase, message) => {
      if (typeof window.DAEDALUS_PROGRESS === "function") window.DAEDALUS_PROGRESS({ phase, message });
    };
    const requestStop = () => { stopRequested = true; };
    async function searchMove(play, sims, onProgress, budget = Infinity) {
      if (searching) throw new Error("A search is already running");
      searching = true;
      stopRequested = false;
      try {
        const evaluator = await loadNetwork(onProgress);
        const settings = cmd("settings");
        // A CPU batch of 32 positions can take minutes before a queued stop
        // gets a turn. One position per batch keeps cancellation practical.
        if (evaluator.slow) cmd("set batch 1");
        try { return await runSearch(evaluator, play, sims, budget); }
        finally { if (evaluator.slow) cmd("set batch " + settings.batch); }
      } finally { searching = false; }
    }

    async function analysisSlice(onProgress) {
      if (searching) return;
      if (usingNet()) {
        const settings = cmd("settings");
        return searchMove(false, 0, onProgress, settings.slice_ms || 120);
      }
      exports.daed_analyse_slice();
    }

    async function runSearch(evaluator, play, sims, budget) {
      const started = performance.now();
      const before = cmd("state");
      if (!beginSearch(sims || 0)) return { ok: false, error: "The game is over" };
      try {
        for (let round = 0; round < 100000; round++) {
          const planes = searchPlanes();
          const count = searchCount();
          if (!count) break;
          const actions = evaluator.net.actions;
          const out = { logits: new Float32Array(count * actions), values: new Float32Array(count),
                        margins: new Float32Array(count), sigmas: new Float32Array(count) };
          // Presets may gather more leaves than fit the GPU's buffers. Evaluate
          // chunks, then deliver the entire batch to the same pending search.
          const chunk = evaluator.slow ? 1 : (evaluator.maxBatch || 16);
          for (let at = 0; at < count; at += chunk) {
            const n = Math.min(chunk, count - at);
            const part = { logits: out.logits.subarray(at * actions, (at + n) * actions),
              values: out.values.subarray(at, at + n), margins: out.margins.subarray(at, at + n),
              sigmas: out.sigmas.subarray(at, at + n) };
            await evaluator.forward(n, planes.subarray(at * 972, (at + n) * 972), part);
            checkSane(part, n, evaluator);
            if (netBroken()) throw new Error(netBroken());
            // CPU inference must let worker messages through between positions.
            await new Promise(resolve => setTimeout(resolve, 0));
          }
          deliver(out);
          if (searchDone() || stopRequested || performance.now() - started >= budget) break;
        }
        return searchFinish(play, Math.round(performance.now() - started));
      } catch (error) {
        // A failed GPU batch must not leave the engine's pending-search flag
        // or virtual losses alive. Rebuild at the same position before retry.
        try { searchFinish(false, 0); cmd("moves " + before.history.join(" ")); } catch (_) {}
        throw error;
      }
    }

    // Whether the session is set to the network. Asked of the engine rather
    // than remembered here, so a `brain` command from anywhere -- the page, a
    // preset, a reload -- is reflected without this file having to watch for it.
    function usingNet() {
      try {
        const state = cmd("state");
        return typeof state.brain === "string" && state.brain.startsWith("network on the card");
      } catch (e) { return false; }
    }

    /// The overlay's heads, computed wherever the network is and formatted by
    /// the engine, so the browser's overlay is the native one.
    async function headsNow() {
      const evaluator = await loadNetwork();
      const ptr = exports.daed_heads_planes();
      const count = words().getUint32(ptr, true);
      const planes = new Float32Array(memory.buffer.slice(ptr + 4, ptr + 4 + count * 4));
      exports.daed_free(ptr, 4 + count * 4);
      const h = await evaluator.heads(planes);
      const put = a => {
        const p = exports.daed_alloc(a.length * 4);
        new Float32Array(memory.buffer, p, a.length).set(a);
        return { ptr: p, len: a.length };
      };
      const t = put(h.traversal), w = put(h.walls);
      const out = take(exports.daed_heads_json(t.ptr, t.len, w.ptr, w.len, h.margin));
      exports.daed_free(t.ptr, t.len * 4);
      exports.daed_free(w.ptr, w.len * 4);
      return JSON.parse(out);
    }

    /// The cheapest possible check that the card is computing the network and
    /// not something else.
    ///
    /// A shader that is subtly wrong still returns numbers, and the search
    /// still runs, and the engine still plays -- badly, for reasons nobody
    /// watching could place. A NaN, or a value outside the range the head can
    /// even produce, or a policy that is perfectly flat, all say the arithmetic
    /// is not the network's. Checked once, on the first batch, then never
    /// again: it costs nothing there and would cost something every batch.
    let sanityChecked = false;
    let sanityNote = "";
    function checkSane(out, count, evaluator) {
      if (sanityChecked || !count) return;
      sanityChecked = true;
      const value = out.values[0], margin = out.margins[0];
      let flat = true;
      const row = out.logits.subarray(0, evaluator.net.actions);
      for (let i = 1; i < row.length; i++) if (row[i] !== row[0]) { flat = false; break; }
      let why = "";
      if (!Number.isFinite(value) || !Number.isFinite(margin)) {
        why = "the network returned " + value + " for the value of the opening position";
      } else if (Math.abs(value) > 1.0001) {
        why = "the value came back as " + value.toFixed(3) + ", which the head cannot produce";
      } else if (flat) {
        why = "every move came back with an identical score, so the policy is not being computed";
      }
      if (why) {
        sanityNote = why;
        if (typeof window.DAEDALUS_ON_BROKEN === "function") window.DAEDALUS_ON_BROKEN(why);
      }
    }

    const netBroken = () => sanityNote;
    const netReady = () => !!net;
    const netStatus = () => netNote;

    // --- the picker -------------------------------------------------------
    //
    // The list is the hardcoded table above, so the UI never has to ask the
    // host what exists. `netAuto` lets the page say WHY a choice was made
    // rather than leaving a phone user to wonder why they got the small one.
    const netList = () => NETS.map(entry => ({
      id: entry.id, name: entry.name, blurb: entry.blurb, needsGpu: entry.needsGpu,
    }));
    const netChoice = () => (chosen ? chosen.id : storedChoice());
    const netAuto = async () => (storedChoice() ? "" : ((await gpuUsable()) ? "gpu" : "cpu"));

    /// Switch networks. Drops the loaded evaluator so the next load picks the
    /// new file up; the caller is expected to re-load and redraw.
    function setNetChoice(id) {
      if (!NET_BY_ID[id]) return false;
      try { localStorage.setItem(CHOICE_KEY, id); } catch (error) { /* see storedChoice */ }
      if (chosen && chosen.id === id) return true;
      net = null;
      netLoading = null;
      chosen = null;
      netNote = "";
      sanityChecked = false;        // a different net deserves its own sanity check
      sanityNote = "";
      return true;
    }

    window.DAEDALUS_WASM = { cmd, snapshot, single: true, beginSearch, searchCount,
                             searchPlanes, deliver, searchDone, searchFinish,
                             loadNetwork, searchMove, analysisSlice, requestStop, netReady, netStatus, usingNet, headsNow, netBroken,
                             netList, netChoice, setNetChoice, netAuto };
    window.dispatchEvent(new Event("daedalus-ready"));
  }

  window.DAEDALUS_BOOT = start().catch(error => {
    // Leaving the flag unset is the signal to fall back to HTTP, which is what
    // the development server wants; a page with neither says so on its face
    // rather than looking merely broken.
    console.error("the wasm engine did not start:", error);
    window.DAEDALUS_WASM = null;
    window.DAEDALUS_ERROR = String(error && error.message || error);
  });
})();
