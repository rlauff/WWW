// Runs the browser engine outside a browser, and checks it against the native
// one.
//
//   node web/check.mjs [weights.daed]
//
// The page is hard to test: headless Chrome dumps its DOM when its virtual
// clock runs out rather than when an await chain finishes, so a search that
// takes real seconds never reports. Node has no such problem and runs exactly
// the same three files -- the wasm module, net.js and the reference forward
// pass -- so what passes here is what the page does.
//
// WebGPU is not available here, so this exercises `CpuNet`. That is the point:
// CpuNet is the reference the shaders were written against, and this is what
// says the reference itself agrees with the engine.

import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

const here = new URL(".", import.meta.url).pathname;
const weightsPath = process.argv[2] || here + "weights/champ.daed";

// net.js is written for a page; give it just enough of one.
globalThis.window = globalThis;
// node 22 has a read-only navigator; net.js only reads navigator.gpu, which is
// absent here, and that is the CpuNet path this harness wants anyway.
new Function(readFileSync(here + "net.js", "utf8"))();
const N = globalThis.DAEDALUS_NET;

const wasm = readFileSync(here + "daedalus.wasm");
let panicked = null;
const { instance } = await WebAssembly.instantiate(wasm, {
  env: {
    daedalus_now_ms: () => performance.now(),
    // A panic on this target is a bare trap; the hook says what and where.
    daedalus_panic: (ptr, len) => {
      panicked = new TextDecoder().decode(
        new Uint8Array(instance.exports.memory.buffer, ptr, len));
      console.error("  PANIC: " + panicked);
    },
  },
});
const ex = instance.exports;
const mem = () => new DataView(ex.memory.buffer);

function cmd(line) {
  const bytes = new TextEncoder().encode(line);
  const ptr = ex.daed_alloc(bytes.length);
  new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  const out = ex.daed_cmd(ptr, bytes.length);
  ex.daed_free(ptr, bytes.length);
  const len = mem().getUint32(out, true);
  const text = new TextDecoder().decode(new Uint8Array(ex.memory.buffer, out + 4, len));
  ex.daed_free(out, 4 + len);
  return JSON.parse(text);
}
function planes() {
  const ptr = ex.daed_search_planes();
  const count = mem().getUint32(ptr, true);
  const data = new Float32Array(ex.memory.buffer.slice(ptr + 4, ptr + 4 + count * 4));
  ex.daed_free(ptr, 4 + count * 4);
  return data;
}
function deliver(out, count, actions) {
  const put = a => {
    const ptr = ex.daed_alloc(a.length * 4);
    new Float32Array(ex.memory.buffer, ptr, a.length).set(a);
    return { ptr, len: a.length };
  };
  const l = put(out.logits.subarray(0, count * actions));
  const v = put(out.values.subarray(0, count));
  const m = put(out.margins.subarray(0, count));
  const s = put(out.sigmas.subarray(0, count));
  ex.daed_search_deliver(l.ptr, l.len, v.ptr, v.len, m.ptr, m.len, s.ptr, s.len);
  for (const b of [l, v, m, s]) ex.daed_free(b.ptr, b.len * 4);
}

let failures = 0;
const check = (what, got, want, tol = 0) => {
  const ok = typeof want === "number" ? Math.abs(got - want) <= tol : got === want;
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${what}: ${got}${ok ? "" : "  (wanted " + want + ")"}`);
};

// ---- 1. the heuristic search, which needs no network at all ----------------
console.log("heuristic search, 4000 sims:");
for (const c of ["set threads 1", "set batch 4", "set sims 4000", "set time_ms 600000",
                 "set temperature 0", "set temp_plies 0", "set arena 400000"]) cmd(c);
cmd("set threads 1"); cmd("set batch 4");
cmd("moves 4 76 13 67 22 58");
let r = cmd("hint");
check("move", r.label, "U");
check("simulations", r.simulations, 3167);
check("nodes", r.nodes, 399946);
check("value", r.value, 0.1657, 1e-4);

// ---- 2. the weight file and the forward pass -------------------------------
console.log("\nweight file and forward pass:");
const net = N.parseDaed(readFileSync(weightsPath).buffer.slice(0));
check("shape", `${net.channels}x${net.blocks}`, "256x20");
check("hidden", net.hidden, 64);
check("actions", net.actions, 140);

cmd("moves 4 76 13 67 22 58");
ex.daed_search_begin(1);
const root = planes();
check("root planes", root.length, 12 * 81);
const one = { logits: new Float32Array(net.actions), values: new Float32Array(1),
              margins: new Float32Array(1), sigmas: new Float32Array(1) };
const cpu = new N.CpuNet(net);
let t = performance.now();
cpu.forward(1, root, one);
console.log(`  (${(performance.now() - t).toFixed(0)} ms a position on the cpu)`);
check("value", one.values[0], 0.4398, 2e-3);
check("margin", one.margins[0], 4.714, 2e-2);
check("sigma", one.sigmas[0], 8.092, 2e-2);

// ---- 3. the whole driven search, against the native numbers ----------------
console.log("\ndriven network search, 8 sims, batch 4:");
for (const c of ["set sims 8", "set batch 4", "set threads 1", "brain net"]) cmd(c);
cmd("set batch 4"); cmd("set threads 1");
check("brain", cmd("state").brain.startsWith("network on the card"), true);
cmd("moves 4 76 13 67 22 58");
ex.daed_search_begin(0);
const out = { logits: new Float32Array(16 * net.actions), values: new Float32Array(16),
              margins: new Float32Array(16), sigmas: new Float32Array(16) };
t = performance.now();
let evaluated = 0;
for (let round = 0; round < 10000; round++) {
  const batch = planes();
  const count = ex.daed_search_count();
  if (!count) break;
  cpu.forward(count, batch, out);
  evaluated += count;
  deliver(out, count, net.actions);
  if (ex.daed_search_done()) break;
}
const finished = JSON.parse((() => {
  const ptr = ex.daed_search_finish(0, 0);
  const len = mem().getUint32(ptr, true);
  const text = new TextDecoder().decode(new Uint8Array(ex.memory.buffer, ptr + 4, len));
  ex.daed_free(ptr, 4 + len);
  return text;
})());
console.log(`  (${evaluated} positions in ${((performance.now() - t) / 1000).toFixed(1)} s)`);
check("move", finished.label, "U");
check("simulations", finished.simulations, 8);
check("nodes", finished.nodes, 1181);
check("value", finished.value, 0.4791, 1e-4);
const st = cmd("status");
check("root value", st.value, 0.484, 1e-4);
check("root visits", st.visits, 8);
check("best prior", st.moves[0].prior, 0.99848, 1e-4);

// ---- 4. the overlay's auxiliary heads --------------------------------------
console.log("\nauxiliary heads (the predictions overlay):");
cmd("moves 4 76 13 67 22 58");
const hp = (() => {
  const ptr = ex.daed_heads_planes();
  const count = mem().getUint32(ptr, true);
  const data = new Float32Array(ex.memory.buffer.slice(ptr + 4, ptr + 4 + count * 4));
  ex.daed_free(ptr, 4 + count * 4);
  return data;
})();
check("heads planes", hp.length, 12 * 81);
t = performance.now();
const aux = cpu.heads(hp);
console.log(`  (${((performance.now() - t) / 1000).toFixed(1)} s on the cpu)`);
const putf = a => {
  const ptr = ex.daed_alloc(a.length * 4);
  new Float32Array(ex.memory.buffer, ptr, a.length).set(a);
  return { ptr, len: a.length };
};
const tv = putf(aux.traversal), wl = putf(aux.walls);
const headsText = (() => {
  const ptr = ex.daed_heads_json(tv.ptr, tv.len, wl.ptr, wl.len, aux.margin);
  const len = mem().getUint32(ptr, true);
  const text = new TextDecoder().decode(new Uint8Array(ex.memory.buffer, ptr + 4, len));
  ex.daed_free(ptr, 4 + len);
  return text;
})();
ex.daed_free(tv.ptr, tv.len * 4); ex.daed_free(wl.ptr, wl.len * 4);
const heads = JSON.parse(headsText);
const sum = a => a.reduce((x, y) => x + y, 0);
check("margin", heads.margin, 4.71, 5e-3);
check("mover", heads.mover, 1);
check("walk_mover sum", sum(heads.walk_mover), 19.4919, 5e-3);
check("walk_other sum", sum(heads.walk_other), 16.9723, 5e-3);
check("wall_h sum", sum(heads.wall_h), 11.6535, 5e-3);
check("wall_v sum", sum(heads.wall_v), 7.0932, 5e-3);
check("walk_mover[0]", heads.walk_mover[0], 0.025, 1e-3);

console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
process.exit(failures ? 1 : 0);
